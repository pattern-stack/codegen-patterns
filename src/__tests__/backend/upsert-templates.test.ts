/**
 * What a generated repository says of its own upserts (UPSERT-1): the uniques `upsertMany` may name, the kind of a
 * family base, and the one call each generated upsert is.
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { backendLocalsFor } from '../derived/_render';
import { withEntities } from './_entity-lookup';

const TEMPLATE = readFileSync(resolve(import.meta.dir, '../../../templates/entity/new/backend/repository.ejs.t'), 'utf8');
const render = (locals: Record<string, unknown>): string =>
	ejs.render(TEMPLATE.slice(TEMPLATE.indexOf('\n---\n', 4) + 5), locals, { rmWhitespace: false });

type Raw = Record<string, unknown>;
const setting = (over: Raw = {}): Raw => ({
	entity: { name: 'setting', plural: 'settings', pattern: 'Metadata' },
	fields: {
		scope: { type: 'string', required: true },
		key: { type: 'string', required: true },
		alias: { type: 'string', unique: true },
		label: { type: 'string', required: true, unique: true },
	},
	unique_indexes: [{ fields: ['scope', 'key'] }, { fields: ['label'], where: 'alias IS NULL', name: 'settings_bare_label' }],
	...over,
});
const repository = (def: Raw) => render(buildBackendLocals(def, withEntities()));
/** The entries of the printed `uniqueKeys`; `null` when it is not printed. */
const uniqueKeys = (source: string) =>
	source.match(/uniqueKeys = \[\n([\s\S]*?)\n {2}\] as const/)?.[1]?.split('\n').map((line) => line.trim()) ?? null;

describe('the uniques a Metadata repository may upsert on', () => {
	it('are every one with no `where:`, by its columns: a field`s and a composite one', () => {
		expect(uniqueKeys(repository(setting()))).toEqual([
			"{ conflictTarget: ['alias'] },",
			"{ conflictTarget: ['label'] },",
			"{ conflictTarget: ['scope', 'key'] },",
		]);
	});

	it('hold the one an empty key`s refusal tells the author to write: the field`s unique under `unique_indexes:`, empty values equal', () => {
		const fields = { alias: { type: 'string' } };
		const unique_indexes = [{ fields: ['alias'], nulls_not_distinct: true }];
		expect(uniqueKeys(repository(setting({ fields, unique_indexes })))).toEqual(["{ conflictTarget: ['alias'], emptyValuesEqual: true },"]);
		// Beside the field's own it is one rule said twice, so the message says "in place of".
		expect(() => repository(setting({ fields: { alias: { type: 'string', unique: true } }, unique_indexes }))).toThrow('Declare it once');
	});

	it('on a tenant-scoped entity leave the tenant out, and say which has a second index for the rows with no tenant, and where empty values are equal', () => {
		const unique_indexes = [
			{ fields: ['scope', 'key'] },
			{ fields: ['scope', 'alias'], nulls_not_distinct: true },
			{ fields: ['key', 'alias'], nulls_not_distinct: false },
		];
		const keys = (tenant_scoped: unknown) => uniqueKeys(repository(setting({ tenant_scoped, unique_indexes })));
		const rest = [
			"{ conflictTarget: ['label'], emptyValuesEqual: true },",
			"{ conflictTarget: ['scope', 'key'], emptyValuesEqual: true },",
			"{ conflictTarget: ['scope', 'alias'], emptyValuesEqual: true },",
			"{ conflictTarget: ['key', 'alias'] },",
		];
		expect(keys({ nullable: true })).toEqual(["{ conflictTarget: ['alias'], noTenantIndex: true },", ...rest]);
		// Where every row has a tenant (KEY-1, the default) there are no such rows, so no index of theirs.
		expect(keys(true)).toEqual(["{ conflictTarget: ['alias'] },", ...rest]);
	});

	it('leave out a global one, which can find another tenant`s row, and one over an expression, which no column names (DDL-1)', () => {
		const unique_indexes = [
			{ fields: ['scope', 'key'] },
			{ fields: ['key'], tenant: false },
			{ fields: [{ expression: 'lower(alias)' }], name: 'settings_alias_lower' },
			{ fields: ['scope', { expression: 'lower(alias)' }], tenant: false, name: 'settings_scope_alias_lower' },
		];
		expect(uniqueKeys(repository(setting({ tenant_scoped: { nullable: true }, unique_indexes })))).toEqual([
			"{ conflictTarget: ['alias'], noTenantIndex: true },",
			"{ conflictTarget: ['label'], emptyValuesEqual: true },",
			"{ conflictTarget: ['scope', 'key'], emptyValuesEqual: true },",
		]);
	});

	it('leave out one over a `match:` column that can be empty: a subquery fills it, so no row can be refused for its empty key', () => {
		const label: Raw = {
			entity: { name: 'label', plural: 'labels' },
			fields: { kind: { type: 'enum', choices: ['x', 'y'], required: true } },
		};
		const clip = (nullable: boolean): Raw => ({
			entity: { name: 'clip', plural: 'clips', pattern: 'Metadata' },
			fields: { name: { type: 'string', required: true } },
			relationships: { label: { type: 'belongs_to', target: 'label', foreign_key: 'label_id', nullable, match: { label_kind: 'kind' } } },
			unique_indexes: [{ fields: ['name'] }, { fields: ['label_kind', 'name'] }, { fields: ['label_kind', 'label_id'], nulls_not_distinct: true }],
		});
		const keys = (nullable: boolean) =>
			uniqueKeys(render(backendLocalsFor({ entities: [label, clip(nullable)], junctions: [] } as never, 'clip') as Record<string, unknown>));
		// Where empty values are equal, two of them are one key, whatever filled them in.
		const equal = "{ conflictTarget: ['labelKind', 'labelId'], emptyValuesEqual: true },";
		expect(keys(true)).toEqual(["{ conflictTarget: ['name'] },", equal]);
		expect(keys(false)).toEqual(["{ conflictTarget: ['name'] },", "{ conflictTarget: ['labelKind', 'name'] },", equal]);
	});

	it('hold the unique a value table and a synced row get from the generator', () => {
		const fields = {
			entity_type: { type: 'string', required: true },
			entity_id: { type: 'uuid', required: true },
			field_definition_id: { type: 'uuid', required: true },
			user_id: { type: 'uuid', required: true },
		};
		const def = setting({
			fields,
			unique_indexes: undefined,
			behaviors: ['external_id_tracking'],
			eav_value_table: true,
			eav_definition_table: 'field_definition',
		});
		expect(uniqueKeys(repository(def))).toEqual([
			"{ conflictTarget: ['entityType', 'entityId', 'fieldDefinitionId'] },",
			"{ conflictTarget: ['provider', 'externalId'] },",
		]);
	});

	it('are printed only where `upsertMany` is inherited, and where there are any', () => {
		expect(uniqueKeys(repository(setting({ entity: { name: 'setting', plural: 'settings', pattern: 'Base' } })))).toBeNull();
		expect(uniqueKeys(repository(setting({ fields: { value: { type: 'string' } }, unique_indexes: undefined })))).toBeNull();
	});
});

describe('under a version (VERSION-1)', () => {
	const entity = (name: string, over: Raw): Raw => ({ entity: { name, plural: `${name}s`, pattern: 'Metadata' }, fields: { code: { type: 'string', required: true } }, ...over });
	const entities = [
		entity('book', { unique_indexes: [{ fields: ['code'] }] }),
		entity('edition', {
			relationships: { book: { type: 'version_of', target: 'book', foreign_key: 'book_id', inverse: 'editions' } },
			unique_indexes: [{ fields: ['code', 'number'], nulls_not_distinct: true }, { fields: ['book_id', 'code', 'number'], nulls_not_distinct: true }],
		}),
		entity('chapter', {
			relationships: {
				edition: { type: 'part_of', target: 'edition', foreign_key: 'edition_id', inverse: 'chapters' },
				after: { type: 'belongs_to', target: 'chapter', foreign_key: 'after_id', on_delete: 'cascade', nullable: true },
			},
			unique_indexes: [{ fields: ['edition_id', 'code'] }, { fields: ['after_id', 'code'] }],
		}),
	];
	const of = (name: string) => uniqueKeys(render(backendLocalsFor({ entities, junctions: [] } as never, name) as Record<string, unknown>));

	it('only a unique that names what the row is under is one: any other could find a row of another version', () => {
		expect(of('chapter')).toEqual(["{ conflictTarget: ['editionId', 'code'] },"]);
		expect((of('edition') ?? []).every((key) => key.includes("'bookId'"))).toBe(true);
		expect(of('edition')).toContain("{ conflictTarget: ['bookId', 'code', 'number'], emptyValuesEqual: true },");
	});

	it('the entity the versions are of is under none, and keeps its own', () => {
		expect(of('book')).toEqual(["{ conflictTarget: ['code'] },"]);
	});
});

describe('a joined-table family', () => {
	const base: Raw = {
		entity: { name: 'notice', plural: 'notices', pattern: 'Metadata' },
		discriminator: 'kind',
		tenant_scoped: true,
		fields: {
			tenant_id: { type: 'uuid', required: true },
			kind: { type: 'enum', choices: ['memo', 'letter'], required: true },
			code: { type: 'string', required: true },
		},
		unique_indexes: [{ fields: ['code'], natural_key: true }],
	};
	const child: Raw = {
		entity: { name: 'letter', plural: 'letters', pattern: 'Metadata' },
		inherits: 'notice',
		fields: { stamp: { type: 'string', required: true, unique: true } },
	};
	const set = { entities: [base, child], junctions: [] } as never;
	const of = (name: string) => render(backendLocalsFor(set, name) as Record<string, unknown>);

	it('the base says which column is the kind, so no upsert changes it', () => {
		expect(of('notice')).toContain("protected override readonly discriminator = 'kind';");
		expect(repository(setting())).not.toContain('discriminator');
	});

	it('the base`s natural-key upsert is one call of the shared one', () => {
		expect(of('notice')).toContain("this.upsertRow(input, { conflictTarget: ['tenantId', 'code'], emptyValuesEqual: true }, tx, { rewrite: via === PAIR_TOUCH });");
	});

	it('the base names each kind with a table of its own, and sends a create to the child`s create, an upsert to its upsert', () => {
		const notice = of('notice');
		expect(notice).toContain("const NOTICE_CHILD_CREATE_PATH = {\n  letter: 'LetterService.create',\n} as const;");
		expect(notice).toContain("const NOTICE_CHILD_UPSERT_PATH = {\n  letter: 'LetterService.upsertByNaturalKey',\n} as const;");
		// `create`, `upsertByNaturalKey` and, by `childKinds`, `upsertMany`; a row that names no kind is of the default one.
		expect(notice.match(/assertBaseOnlyKind\('notice', this\.insertedKind\(input\), \w+, via\)/g)).toEqual([
			"assertBaseOnlyKind('notice', this.insertedKind(input), NOTICE_CHILD_CREATE_PATH, via)",
			"assertBaseOnlyKind('notice', this.insertedKind(input), NOTICE_CHILD_UPSERT_PATH, via)",
		]);
		expect(notice).toContain('childKinds = NOTICE_CHILD_UPSERT_PATH;');
		expect(of('letter')).not.toContain('childKinds');
	});

	it('a base with no natural key has no upsert to send the caller to: its batch names the child`s create', () => {
		const keyless = { ...base, unique_indexes: [{ fields: ['code'] }] };
		const notice = render(backendLocalsFor({ entities: [keyless, child], junctions: [] } as never, 'notice') as Record<string, unknown>);
		expect(notice).toContain("const NOTICE_CHILD_CREATE_PATH = {\n  letter: 'LetterService.create',\n} as const;");
		expect(notice).toContain('childKinds = NOTICE_CHILD_CREATE_PATH;');
		expect(notice).not.toContain('CHILD_UPSERT_PATH');
	});

	it('the child writes both rows or neither, on a savepoint of the caller`s transaction', () => {
		const letter = of('letter');
		expect(letter.match(/return in(Savepoint|Transaction)Again\(/g)).toEqual([
			'return inSavepointAgain(', // create
			'return inSavepointAgain(', // update
			'return inTransactionAgain(', // delete: one write, the base's
			'return inTransactionAgain(', // restore: likewise
			'return inSavepointAgain(', // upsertByNaturalKey
		]);
	});

	it('the errors of an upsert call it by its entity`s name, and a repository with no upsert doesn`t say', () => {
		expect(of('notice')).toContain("protected override readonly entityName = 'notice';");
		expect(repository(setting({ entity: { name: 'setting', plural: 'settings', pattern: 'Base' } }))).not.toContain('readonly entityName');
	});

	it('the child names no unique for `upsertMany`: its row is written with its base`s', () => {
		expect(uniqueKeys(of('notice'))).toEqual(["{ conflictTarget: ['code'], emptyValuesEqual: true },"]);
		expect(uniqueKeys(of('letter'))).toBeNull();
	});

	it('the child works out what it sets before its base`s row is written', () => {
		const letter = of('letter');
		const set = letter.indexOf("const set = this.conflictSet(own, ['id']);");
		expect(set).toBeGreaterThan(-1);
		expect(letter.indexOf('this.baseRepo.upsertByNaturalKey(')).toBeGreaterThan(set);
	});
});

describe('on a user_tracking entity the upsert names the person (UNIQUE-1)', () => {
	const tracked = (over: Raw = {}): Raw =>
		setting({ behaviors: ['user_tracking'], unique_indexes: [{ fields: ['scope', 'key'], natural_key: true }], ...over });

	it('every conflictTarget ends in userId, the tenant left out', () => {
		expect(uniqueKeys(repository(tracked({ tenant_scoped: true })))).toEqual([
			"{ conflictTarget: ['alias', 'userId'] },",
			"{ conflictTarget: ['label', 'userId'] },",
			"{ conflictTarget: ['scope', 'key', 'userId'] },",
		]);
	});

	it('a rule with `user: false` stays without it', () => {
		const unique_indexes = [{ fields: ['scope', 'key'], user: false }];
		expect(uniqueKeys(repository(tracked({ unique_indexes, fields: { scope: { type: 'string', required: true }, key: { type: 'string', required: true } } })))).toEqual([
			"{ conflictTarget: ['scope', 'key'] },",
		]);
	});

	it('a natural key with a tenant that can be empty is two indexes, and one key that says so', () => {
		const source = repository(tracked({ tenant_scoped: { nullable: true } }));
		expect(source).toContain("{ conflictTarget: ['tenantId', 'scope', 'key', 'userId'], noTenantIndex: true }");
		const { uniqueIndexExpressions, tableConstraints } = buildBackendLocals(tracked({ tenant_scoped: { nullable: true } }), withEntities()) as Record<string, any>;
		const printed = (tableConstraints ?? uniqueIndexExpressions).map((c: { name: string }) => c.name);
		expect(printed).toEqual(expect.arrayContaining(['settings_tenant_id_scope_key_uniq', 'settings_scope_key_uniq']));
	});
});
