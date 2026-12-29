/**
 * Which keys a write is checked over (REF-2 §1): one row of the table of keys per test, over `checkedReferencesOf`, and the text
 * the relations manifest prints of them. What the runtime does with the list: the Postgres tests in `test/scaffold/tests/`.
 */
import { describe, expect, it } from 'bun:test';

import { buildRelationsManifest } from '../../../emitters/relations/emit-manifest';
import { canDropRow, checkedReferencesOf, checkedReferencesOfPayload, referencesConstName, scopeOfEntity, type ScopeSet } from '../../../emitters/relations/scope';
import type { EntityDefinition } from '../../../schema/entity-definition.schema';

type Raw = Record<string, unknown>;

const uuid = { type: 'uuid' };
const to = (target: string, foreign_key = `${target}_id`, more: Raw = {}) => ({ type: 'belongs_to', target, foreign_key, ...more });
const entity = (name: string, more: Raw = {}): Raw => ({ entity: { name, plural: `${name}s` }, fields: {}, ...more });

/** A diary that is private, a tag anybody reads. */
const diary = entity('diary', { entity: { name: 'diary', plural: 'diarys', table: 'the_diaries' }, behaviors: ['user_tracking'] });
const tag = entity('tag');

function setOf(entities: Raw[], tenantEntity: string | null = null): ScopeSet {
	const byName = new Map(entities.map((e) => [(e.entity as { name: string }).name, e as unknown as EntityDefinition]));
	// What makes an entity the tenant is a key over a tenant column onto it, so a tenant set is given one.
	if (tenantEntity !== null) {
		byName.set('pin', entity('pin', { tenant_scoped: true, relationships: { [tenantEntity]: to(tenantEntity) } }) as unknown as EntityDefinition);
	}
	return {
		definitions: () => byName.values(),
		definitionOf: (name) => byName.get(name),
		pluralOf: (name) => byName.get(name)?.entity.plural,
		tenancyColumn: tenantEntity === null ? 'tenant_id' : `${tenantEntity}_id`,
		tablePrefix: '',
	};
}
const referencesOf = (name: string, ...entities: Raw[]) => checkedReferencesOf(name, setOf(entities));
const inHouseholds = (name: string, ...entities: Raw[]) => checkedReferencesOf(name, setOf(entities, 'household'));
const keys = (list: ReadonlyArray<{ key: string }>) => list.map((r) => r.key);
const note = (more: Raw) => entity('note', more);

const privately = { tenantScoped: false, softDelete: false, userTracking: true };

describe('the keys that are checked (REF-2 §1)', () => {
	it('a belongs_to onto a row that can be dropped, with the target scope whole; none onto one that can not', () => {
		const relationships = { diary: to('diary'), tag: to('tag') };
		expect(referencesOf('note', note({ relationships }), diary, tag)).toEqual([{ table: 'diarys', key: 'diaryId', scope: privately, whole: true }]);
	});

	it("a part's owner and a version's are asked already, so their keys are not here", () => {
		const part = note({ relationships: { diary: { type: 'part_of', target: 'diary', foreign_key: 'diary_id', inverse: 'notes' } } });
		const version = note({ relationships: { diary: { type: 'version_of', target: 'diary', foreign_key: 'diary_id', inverse: 'versions' } } });
		expect(referencesOf('note', part, diary)).toEqual([]);
		expect(referencesOf('note', version, diary)).toEqual([]);
	});

	it('a to-one role, over its own column; a many role holds no key', () => {
		const roles = { host: { target: 'diary', cardinality: 'one' }, guests: { target: 'diary', cardinality: 'many', via: 'diary_note' } };
		expect(keys(referencesOf('note', note({ roles }), diary))).toEqual(['hostDiaryId']);
	});

	it("a field's foreign_key onto a generated table, with the column it names when that is not id", () => {
		const fields = {
			by_id: { ...uuid, foreign_key: 'the_diaries.id' },
			by_code: { type: 'string', foreign_key: 'the_diaries.share_code' },
			elsewhere: { ...uuid, foreign_key: 'a_table_of_the_apps.id' },
		};
		expect(referencesOf('note', note({ fields }), diary)).toEqual([
			{ table: 'diarys', key: 'byId', scope: privately, whole: true },
			{ table: 'diarys', key: 'byCode', column: 'shareCode', scope: privately, whole: true },
		]);
	});

	it("a junction's payload key; a junction with one names its list even when it is empty, one with none has no list", () => {
		const set = setOf([diary, tag]);
		expect(keys(checkedReferencesOfPayload({ diary_ref: { foreign_key: 'the_diaries.id' }, title: {} }, set)!)).toEqual(['diaryRef']);
		expect(checkedReferencesOfPayload({ tag_ref: { foreign_key: 'tags.id' } }, set)).toEqual([]);
		expect(checkedReferencesOfPayload({ title: {}, other: { foreign_key: 'a_table_of_the_apps.id' } }, set)).toBeNull();
	});

	it("one entry for a column that two declarations hold, and then the relationship's counts", () => {
		const declared = note({
			tenant_scoped: true,
			fields: { household_id: { ...uuid, required: true }, to_id: { ...uuid, foreign_key: 'households.id' } },
			relationships: { to: to('household', 'to_id', { cross_tenant: true }) },
		});
		// The field alone would be checked, the tenant being asked; the relationship says the key may leave it.
		expect(inHouseholds('note', declared, entity('household', { behaviors: [] }))).toEqual([]);
	});

	it('two relationships on one column: each target is asked, and one table under one scope once', () => {
		const both = note({ relationships: { tag: to('tag', 'subject_id'), diary: to('diary', 'subject_id'), again: to('diary', 'subject_id') } });
		expect(referencesOf('note', both, tag, diary)).toEqual([{ table: 'diarys', key: 'subjectId', scope: privately, whole: true }]);
		const bin = entity('bin', { behaviors: ['soft_delete'] });
		const hidden = note({ relationships: { bin: to('bin', 'subject_id'), diary: to('diary', 'subject_id') } });
		expect(referencesOf('note', hidden, bin, diary).map(({ table, key }) => [table, key])).toEqual([['bins', 'subjectId'], ['diarys', 'subjectId']]);
		// A part's owner is asked by its own scope, and a second target on that column here.
		const owner = { type: 'part_of', target: 'bin', foreign_key: 'subject_id', inverse: 'notes' };
		const part = note({ relationships: { bin: owner, same: to('bin', 'subject_id'), diary: to('diary', 'subject_id') } });
		expect(referencesOf('note', part, bin, diary).map(({ table, key }) => [table, key])).toEqual([['diarys', 'subjectId']]);
	});

	it('a row that follows one that can be dropped: soft delete, a kind of a private base, a part of a private owner', () => {
		const binned = entity('bin', { behaviors: ['soft_delete'] });
		const base = entity('page', { behaviors: ['user_tracking'], discriminator: 'kind' });
		const kind = entity('sketch', { inherits: 'page' });
		const part = entity('line', { relationships: { diary: { type: 'part_of', target: 'diary', foreign_key: 'diary_id', inverse: 'lines' } } });
		const relationships = { bin: to('bin'), sketch: to('sketch'), line: to('line') };
		expect(keys(referencesOf('note', note({ relationships }), binned, base, kind, part, diary))).toEqual(['binId', 'sketchId', 'lineId']);
	});

	it("a base through its kind's private owner", () => {
		const base = entity('page', { discriminator: 'kind' });
		const kind = entity('sketch', { inherits: 'page', relationships: { diary: { type: 'part_of', target: 'diary', foreign_key: 'diary_id', inverse: 'sketches' } } });
		expect(keys(referencesOf('note', note({ relationships: { page: to('page') } }), base, kind, diary))).toEqual(['pageId']);
	});

	it('a table that refers to itself', () => {
		const folder = entity('folder', { behaviors: ['soft_delete'], relationships: { parent: to('folder', 'parent_id') } });
		expect(keys(referencesOf('folder', folder))).toEqual(['parentId']);
	});
});

describe('a key and the tenant (REF-2 §1, TEN-2)', () => {
	const household = entity('household');
	const account = entity('account', { tenant_scoped: true });
	const room = entity('room', { relationships: { household: { type: 'part_of', target: 'household', foreign_key: 'household_id', inverse: 'rooms' } } });
	const gift = (relationships: Raw, scoped = true) => entity('gift', { ...(scoped ? { tenant_scoped: true } : {}), relationships });

	it("is not checked where the key holds it: the row's own tenant, and a tenant's row beside it", () => {
		expect(inHouseholds('gift', gift({ household: to('household'), account: to('account') }), household, account)).toEqual([]);
	});

	it('is checked where nothing holds it: a part of the tenant with no tenant column, and a second key onto the tenant', () => {
		const relationships = { household: to('household'), room: to('room'), to_household: to('household', 'to_household_id') };
		expect(keys(inHouseholds('gift', gift(relationships), household, room))).toEqual(['roomId', 'toHouseholdId']);
	});

	it('a tenant_scoped part of the tenant is held by its own column, so its tenant row does not make it checked', () => {
		const shelf = entity('shelf', {
			tenant_scoped: true,
			relationships: { household: { type: 'part_of', target: 'household', foreign_key: 'household_id', inverse: 'shelfs' } },
		});
		expect(inHouseholds('gift', gift({ shelf: to('shelf') }), household, shelf)).toEqual([]);
	});

	it('the tenant that can be soft-deleted is checked as any such row', () => {
		expect(keys(inHouseholds('gift', gift({ household: to('household') }), entity('household', { behaviors: ['soft_delete'] })))).toEqual(['householdId']);
	});

	it('cross_tenant asks no tenant: nothing to ask of a plain row, and whose it is of a private one', () => {
		const crossing = { cross_tenant: true };
		const relationships = { to_household: to('household', 'to_household_id', crossing), room: to('room', 'room_id', crossing) };
		expect(inHouseholds('gift', gift(relationships), household, room)).toEqual([]);
		const owned = entity('account', { tenant_scoped: true, behaviors: ['user_tracking'] });
		expect(inHouseholds('gift', gift({ account: to('account', 'account_id', crossing) }, false), household, owned)).toEqual([
			{ table: 'accounts', key: 'accountId', scope: privately, whole: false },
		]);
	});
});

describe('a person seen through a membership (PEOPLE-1)', () => {
	const household = entity('household');
	const user = (more: Raw = {}) => entity('user', { seen_through: 'member', ...more });
	const member = (more: Raw = {}) => entity('member', { tenant_scoped: true, relationships: { household: to('household'), user: to('user') }, ...more });
	const purchase = entity('purchase', { tenant_scoped: true, relationships: { household: to('household'), paid_by: to('user', 'paid_by_id') } });
	const membership = { tenantScoped: true, tenantColumn: 'householdId', softDelete: false, userTracking: false };
	const seen = { tenantScoped: false, softDelete: false, userTracking: false, seenThrough: { table: 'members', key: 'userId', scope: membership } };

	it("a key onto them is checked with the whole scope; the membership's own is not, or nobody could be added", () => {
		expect(inHouseholds('purchase', household, user(), member(), purchase)).toEqual([{ table: 'users', key: 'paidById', scope: seen, whole: true }]);
		expect(inHouseholds('member', household, user(), member())).toEqual([]);
	});

	it("the membership's own key still asks what else can drop the person, written out", () => {
		const refs = inHouseholds('member', household, user({ behaviors: ['soft_delete'] }), member());
		expect(refs).toEqual([{ table: 'users', key: 'userId', scope: { tenantScoped: false, softDelete: true, userTracking: false }, whole: false }]);
	});

	it("a membership that isn't tenant_scoped says the tenant by its key onto it, with the axis on all the same", () => {
		const set = setOf([household, user(), member({ tenant_scoped: false }), purchase], 'household');
		expect(scopeOfEntity('member', set)).toBeNull();
		expect(scopeOfEntity('user', set)).toEqual(seen);
	});

	it('a kind of a person is asked through its base', () => {
		const party = user({ discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['staff', 'guest'], required: true } } });
		const shift = entity('shift', { tenant_scoped: true, relationships: { household: to('household'), staff: to('staff') } });
		const [ref] = inHouseholds('shift', household, party, member(), entity('staff', { inherits: 'user' }), shift);
		expect(ref).toMatchObject({ table: 'staffs', key: 'staffId', scope: { baseScope: { table: 'users', scope: seen } } });
	});

	it('the manifest prints it last in the scope, and names the constant for the key', () => {
		const out = buildRelationsManifest({
			tables: [],
			warnings: [],
			tableScopes: [{ table: 'users', scope: scopeOfEntity('user', setOf([household, user(), member()], 'household')) }],
			references: [{ table: 'purchases', entries: inHouseholds('purchase', household, user(), member(), purchase) }],
			versionTrees: [],
			cascades: [],
		});
		expect(out).toContain(
			"export const USERS_SCOPE = tableScope(schema.users, { tenantScoped: false, softDelete: false, userTracking: false, seenThrough: { table: schema.members, key: 'userId', scope: { tenantScoped: true, tenantColumn: 'householdId', softDelete: false, userTracking: false } } });",
		);
		expect(out).toContain("\t{ table: schema.users, key: 'paidById', scope: USERS_SCOPE },\n");
	});
});

describe('canDropRow', () => {
	it('is false for a tenant alone, its own or a followed row\'s', () => {
		const axis = { tenantScoped: true, tenantColumn: 'id', softDelete: false, userTracking: false };
		expect(canDropRow(axis)).toBe(false);
		expect(canDropRow({ tenantScoped: false, softDelete: false, userTracking: false, ownerScope: { table: 'households', key: 'householdId', scope: axis } })).toBe(false);
		expect(canDropRow({ ...axis, softDelete: true })).toBe(true);
	});
});

describe('the manifest text (REF-2 §1)', () => {
	it('names the target scope constant, writes out a scope with the tenant off, and comes after every scope constant', () => {
		const out = buildRelationsManifest({
			tables: [],
			warnings: [],
			tableScopes: [{ table: 'diarys', scope: privately }],
			references: [
				{ table: 'account_notes', entries: [{ table: 'diarys', key: 'diaryId', scope: privately, whole: true }] },
				{ table: 'gifts', entries: [{ table: 'diarys', key: 'diaryRef', column: 'shareCode', scope: privately, whole: false }] },
				{ table: 'noteTags', entries: [] },
			],
			versionTrees: [],
			cascades: [],
		});
		expect(out).toContain("import { scopeSql, tableScope, type ScopeConfig, type LinkEnd } from '@shared/base-classes/scope-filters';");
		expect(out).toContain(
			"export const ACCOUNT_NOTES_REFERENCES: readonly LinkEnd[] = [\n\t{ table: schema.diarys, key: 'diaryId', scope: DIARYS_SCOPE },\n];\n",
		);
		expect(out).toContain("\t{ table: schema.diarys, key: 'diaryRef', column: 'shareCode', scope: { tenantScoped: false, softDelete: false, userTracking: true } },");
		expect(out).toContain('export const NOTE_TAGS_REFERENCES: readonly LinkEnd[] = [];\n');
		expect(out.indexOf('ACCOUNT_NOTES_REFERENCES')).toBeGreaterThan(out.indexOf('export const DIARYS_SCOPE'));
		expect(referencesConstName('accountNotes')).toBe('ACCOUNT_NOTES_REFERENCES');
	});
});
