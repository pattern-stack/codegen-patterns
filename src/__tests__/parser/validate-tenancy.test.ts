/**
 * `validateTenancy` and its two questions: each entity's tenant column (#791, #868: what `resolveTenancy` refuses for one entity when
 * generating, over the whole set), and which entity is the tenant itself (TEN-2).
 *
 * TEN-2 over a set of YAML files, as `entity validate` and `entity new` read it: the refusals name the file, the warning ends with
 * either answer, and P5 and the custom fields know the tenant's own entity.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'yaml';

import { analyzeDomain } from '../../index';
import { validateTenancy } from '../../parser/validate-tenancy';
import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';

type Doc = Record<string, unknown>;
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const doc = (name: string, rest: Doc = {}): Doc => ({ entity: { name, plural: `${name}s` }, fields: { name: { type: 'string', required: true } }, ...rest });
const key = (type = 'belongs_to', foreign_key = 'household_id', rest: Doc = {}) => ({ relationships: { household: { type, target: 'household', foreign_key, ...rest } } });
const household = doc('household');
const task = doc('task', { tenant_scoped: true, ...key() });

async function issuesOf(docs: Doc[], opts: { tablePrefix?: string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'ten2-'));
	dirs.push(dir);
	for (const d of docs) writeFileSync(join(dir, `${(d.entity as { name: string }).name}.yaml`), yaml.stringify(d));
	const { issues } = await analyzeDomain(dir, { nonEntityDirs: [], tenancyColumn: 'household_id', ...opts });
	return issues.filter((i) => i.severity !== 'info').map((i) => ({ ...i, path: i.path?.replace(`${dir}/`, '') }));
}
const about = (issues: Awaited<ReturnType<typeof issuesOf>>, pattern: RegExp) => issues.filter((i) => pattern.test(i.type));

describe('validateTenancy (TEN-2)', () => {
	it('a set with one answer has nothing to say', async () => {
		expect(await issuesOf([household, task])).toEqual([]);
	});

	it('a set with none is an error in the file of the entity it is about', async () => {
		const issues = about(await issuesOf([household, doc('note', { tenant_scoped: true })]), /^tenant_/);
		expect(issues).toMatchObject([{ severity: 'error', type: 'tenant_entity_unsaid', entity: 'household', path: 'household.yaml' }]);
	});

	it("finds it by a field's foreign_key under the project's table prefix", async () => {
		const note = (table: string) => doc('note', { tenant_scoped: true, fields: { household_id: { type: 'uuid', required: true, foreign_key: `${table}.id` } } });
		expect(about(await issuesOf([household, note('app_households'), doc('member', key())], { tablePrefix: 'app_' }), /^tenant_/)).toMatchObject([
			{ type: 'tenant_unsaid', entity: 'member' },
		]);
	});

	it('warns of an entity that names the tenant and says nothing, and both answers end it', async () => {
		const member = (rest: Doc = {}) => issuesOf([household, task, doc('member', { ...key(), ...rest })]);
		expect(await member()).toMatchObject([{ severity: 'warning', type: 'tenant_unsaid', entity: 'member', path: 'member.yaml' }]);
		expect(await member({ tenant_scoped: false })).toEqual([]);
		expect(await member({ tenant_scoped: true })).toEqual([]);
	});

	it('a tenant that says tenant_scoped too is refused once, here: the references to it say nothing of it (KEY-1)', async () => {
		const scoped = doc('household', { tenant_scoped: { column: 'operator_id' } });
		expect(await issuesOf([scoped, task])).toMatchObject([{ severity: 'error', type: 'tenant_entity_scoped', entity: 'household' }]);
	});

	it('says both in one call: a column nobody can resolve, and an entity that names the tenant and says nothing of its own rows', async () => {
		const note = doc('note', { tenant_scoped: true, fields: { household_id: { type: 'uuid' } } });
		expect((await issuesOf([household, task, note, doc('member', key())])).map((i) => [i.type, i.severity, i.entity, i.path])).toEqual([
			['tenant_column', 'error', 'note', 'note.yaml'],
			['tenant_unsaid', 'warning', 'member', 'member.yaml'],
		]);
	});
});

describe('P5 and a part of the tenant (TEN-2)', () => {
	const address = (foreign_key: string, rest: Doc = {}) => doc('address', { ...rest, ...key('part_of', foreign_key, { inverse: 'addresses' }) });

	it('takes a part keyed by its tenant column, and one with no tenant column under any key', async () => {
		expect(await issuesOf([household, task, address('household_id', { tenant_scoped: true })])).toEqual([]);
		expect(await issuesOf([household, task, address('home_id')])).toEqual([]);
	});

	it('refuses a tenant_scoped part under another key: it could say it is one tenant’s and be part of another', async () => {
		const [issue, ...rest] = await issuesOf([household, task, address('home_id', { tenant_scoped: true })]);
		expect(rest).toEqual([]);
		expect(issue).toMatchObject({ severity: 'error', type: 'part_of_tenancy', entity: 'address' });
		expect(issue!.message).toContain("'household' is the tenant itself");
		expect(issue!.message).toContain("write 'foreign_key: household_id'");
	});
});

describe('custom fields on the tenant (TEN-2)', () => {
	it('are refused by name, alone: the advice to make the owner tenant_scoped would be wrong here', async () => {
		for (const own of [{ eav: true }, { custom_fields: true }]) {
			const issues = about(await issuesOf([doc('household', own), task]), /^custom_fields/);
			expect(issues).toMatchObject([{ severity: 'error', type: 'custom_fields_on_the_tenant', entity: 'household', path: 'household.yaml' }]);
			expect(issues[0]!.message).toContain(`Take '${Object.keys(own)[0]}`);
		}
	});
});

const source = (raw: Doc) => ({
	definition: EntityDefinitionSchema.parse({ entity: { name: 'note', plural: 'notes' }, fields: {}, ...raw }),
	filePath: '/entities/note.yaml',
});
const columnIssues = (raw: Doc) => validateTenancy([source(raw)], { tenancyColumn: 'tenant_id', tablePrefix: '' }).issues;
const messages = (raw: Doc) => columnIssues(raw).map((i) => i.message);

describe('the tenant column (#791, #868)', () => {
	it('an emitted column, a required field and a nullable one are fine', () => {
		expect(messages({ tenant_scoped: true })).toEqual([]);
		expect(messages({ tenant_scoped: { nullable: true } })).toEqual([]);
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid', required: true } } })).toEqual([]);
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid', nullable: true } } })).toEqual([]);
	});

	it('a field that says neither is refused: the definition keeps that nobody said it', () => {
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid' } } })).toEqual([
			expect.stringContaining("the tenant column 'tenant_id' says neither 'required: true' nor 'nullable: true'"),
		]);
	});

	it('a field that is not a uuid, a column of a behavior, and nullable said in the wrong place', () => {
		expect(messages({ tenant_scoped: true, fields: { tenant_id: { type: 'string', required: true } } })[0]).toContain('must be a uuid');
		expect(messages({ tenant_scoped: { column: 'created_at' }, behaviors: ['timestamps'] })[0]).toContain("collides with the 'created_at' column");
		expect(messages({ tenant_scoped: { nullable: true }, fields: { tenant_id: { type: 'uuid', required: true } } })[0]).toContain('drop it here');
	});

	it('names the entity and its file', () => {
		const [issue] = columnIssues({ tenant_scoped: true, fields: { tenant_id: { type: 'uuid' } } });
		expect(issue).toMatchObject({ severity: 'error', entity: 'note', path: '/entities/note.yaml' });
	});

	it('`tenant_scoped: {}` says nothing, and is refused by the schema', () => {
		expect(() => source({ tenant_scoped: {} })).toThrow("tenant_scoped: write 'true'");
	});
});
