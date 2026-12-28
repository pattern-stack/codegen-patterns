/**
 * RFC-0006 §4, §5, §2.4 (#875, S4) — the pure parts of the pair writes, without a database.
 *
 * The generated repositories are driven against Postgres by
 * `test/scaffold/tests/inheritance-writes.test.ts`; this file pins what has no
 * need of one: the owner split, the transaction rule, the derived-column
 * subquery's SQL, and the lifecycle events a child service emits under both
 * names. What an upsert sets is `upsert.spec.ts`.
 */
import { describe, expect, it, mock } from 'bun:test';
import {
	line, PgDialect, pgTable, text, uuid, type PgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

import * as pgCore from 'drizzle-orm/pg-core';

import { deriveFieldFacts } from '../../../derived/columns/fields';
import { FieldTypeSchema } from '../../../schema/entity-definition.schema';
import { DRIZZLE_IMPORT_MAP, drizzlePostgresColumns } from '../../../targets/drizzle/postgres/columns';
import { BaseService, type IBaseRepository } from '../../../../runtime/base-classes/base-service';
import {
	anyValueOf,
	assertBaseOnlyKind,
	fillDerivedColumns,
	holdsInserted,
	inTransaction,
	KindRequiresChildError,
	MatchColumnImmutableError,
	PAIR_TOUCH,
	PAIR_WRITE,
	splitByOwner,
	type DerivedColumn,
} from '../../../../runtime/base-classes/inheritance';

describe('splitByOwner', () => {
	const baseKeys = new Set(['id', 'kind', 'tenantId', 'occurredAt']);

	it('sends the base\'s columns to the base and the rest to the child', () => {
		const { base, own } = splitByOwner(
			{ occurredAt: 1, title: 'standup', tenantId: 't', startsAt: 2 },
			baseKeys,
		);
		expect(base).toEqual({ occurredAt: 1, tenantId: 't' });
		expect(own).toEqual({ title: 'standup', startsAt: 2 });
	});

	it('drops an undefined value: an absent key, not an instruction to clear', () => {
		const { base, own } = splitByOwner({ occurredAt: undefined, link: undefined, endsAt: null }, baseKeys);
		expect(base).toEqual({});
		expect(own).toEqual({ endsAt: null });
	});
});

describe('inTransaction', () => {
	it('joins the caller\'s transaction and opens none', async () => {
		const transaction = mock(async () => undefined);
		const tx = { marker: 'caller' };
		const result = await inTransaction({ transaction } as never, tx as never, async (t) => (t as never as typeof tx).marker);
		expect(result).toBe('caller');
		expect(transaction).not.toHaveBeenCalled();
	});

	it('opens one when none is passed, and hands the callback its handle', async () => {
		const handle = { marker: 'opened' };
		const transaction = mock(async (fn: (t: unknown) => Promise<unknown>) => fn(handle));
		const result = await inTransaction({ transaction } as never, undefined, async (t) => (t as never as typeof handle).marker);
		expect(result).toBe('opened');
		expect(transaction).toHaveBeenCalledTimes(1);
	});

	it('lets a failure out of the callback propagate (so the driver rolls back)', async () => {
		const transaction = mock(async (fn: (t: unknown) => Promise<unknown>) => fn({}));
		await expect(
			inTransaction({ transaction } as never, undefined, async () => {
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');
	});
});

describe('holdsInserted', () => {
	const items = pgTable('items', { source: text('source').notNull(), groupKey: text('group_key'), level: text('level').default('basic') });
	const render = (column: Parameters<typeof holdsInserted>[0], value: unknown) => {
		const { sql, params } = new PgDialect().sqlToQuery(holdsInserted(column, value));
		return [sql, ...params];
	};

	it('a value is compared, an empty one is matched with IS NULL', () => {
		expect(render(items.source, 's')).toEqual(['"items"."source" = $1', 's']);
		expect(render(items.groupKey, null)).toEqual(['("items"."group_key" is null)']);
	});

	it('a value left out went in as the column\'s default: that is what the row holds, and with none it is empty', () => {
		expect(render(items.level, undefined)).toEqual(['"items"."level" = $1', 'basic']);
		expect(render(items.groupKey, undefined)).toEqual(['("items"."group_key" is null)']);
		// Written as empty, over the default.
		expect(render(items.level, null)).toEqual(['("items"."level" is null)']);
	});
});

describe('assertBaseOnlyKind', () => {
	const paths = { meeting: 'MeetingService.create', email: 'EmailService.create' };

	it('refuses a kind that has a child table, naming its create path', () => {
		try {
			assertBaseOnlyKind('communication', 'meeting', paths);
			throw new Error('did not throw');
		} catch (err) {
			expect(err).toBeInstanceOf(KindRequiresChildError);
			expect((err as KindRequiresChildError).createPath).toBe('MeetingService.create');
			expect((err as Error).message).toContain('MeetingService.create');
		}
	});

	it('passes a base-only kind, and an absent one', () => {
		expect(() => assertBaseOnlyKind('communication', 'message', paths)).not.toThrow();
		expect(() => assertBaseOnlyKind('communication', undefined, paths)).not.toThrow();
		// `constructor` is not a kind.
		expect(() => assertBaseOnlyKind('communication', 'constructor', paths)).not.toThrow();
	});

	it("passes a child's own pair write (via PAIR_WRITE), and only that", () => {
		expect(() => assertBaseOnlyKind('communication', 'meeting', paths, PAIR_WRITE)).not.toThrow();
		expect(() => assertBaseOnlyKind('communication', 'meeting', paths, PAIR_TOUCH)).not.toThrow();
		expect(() => assertBaseOnlyKind('communication', 'meeting', paths, undefined)).toThrow(KindRequiresChildError);
	});
});

describe('fillDerivedColumns — the match: subquery', () => {
	/** A kind column as it is generated (ENUM-1): text, typed by its choices. */
	const kindColumn = (name: string) => text(name, { enum: ['meeting', 'email', 'message'] });
	const communications = pgTable('communications', { id: uuid('id').primaryKey(), kind: kindColumn('kind').notNull() });
	const roles = pgTable('participant_roles', { id: uuid('id').primaryKey(), kind: kindColumn('kind').notNull() });
	const participants = pgTable('participants', {
		id: uuid('id').primaryKey(),
		communicationId: uuid('communication_id').notNull(),
		roleId: uuid('role_id').notNull(),
		communicationKind: kindColumn('communication_kind').notNull(),
	});
	const dialect = new PgDialect();
	const render = (value: unknown) => dialect.sqlToQuery(value as never);

	const fromCommunication = {
		fkKey: 'communicationId',
		fkColumn: participants.communicationId,
		parentTable: communications,
		parentId: communications.id,
		parentValue: communications.kind,
	};
	const fromRole = {
		fkKey: 'roleId',
		fkColumn: participants.roleId,
		parentTable: roles,
		parentId: roles.id,
		parentValue: roles.kind,
	};
	const derived: DerivedColumn[] = [{ key: 'communicationKind', sources: [fromCommunication, fromRole] }];

	it('create: a scalar subquery on the parent\'s primary key, in the same statement; the caller\'s value is overwritten', () => {
		const out = fillDerivedColumns(
			'participant',
			{ communicationId: 'c1', roleId: 'r1', communicationKind: 'email' },
			'create',
			[{ key: 'communicationKind', sources: [fromCommunication] }],
		);
		const q = render(out.communicationKind);
		expect(q.sql).toBe(
			`coalesce((select "_parent"."kind" from "communications" as "_parent" where "_parent"."id" = $1), 'meeting')`,
		);
		expect(q.params).toEqual(['c1']);
		// The other columns are untouched.
		expect(out.communicationId).toBe('c1');
	});

	it("a column a CHECK holds falls back to a value the check allows, not to its type's", () => {
		const held: DerivedColumn[] = [{ key: 'communicationKind', anyValue: "it's", sources: [fromCommunication] }];
		expect(render(fillDerivedColumns('participant', { communicationId: 'c1' }, 'create', held).communicationKind).sql).toEndWith(", 'it''s')");
		const excluded = { communicationId: sql`excluded.communication_id` };
		expect(render(fillDerivedColumns('participant', excluded, 'update', held).communicationKind).sql).toContain("is not null then 'it''s' else (select");
	});

	// A CHECK is asked before the key, so a value it refuses would hide the reference that names no row (ENUM-1).
	it('text with choices falls back to its first choice, quoted; text without any to the empty string', () => {
		const table = pgTable('t', { kind: text('kind', { enum: ["won't", 'will'] }), note: text('note') });
		expect(render(anyValueOf(table.kind)).sql).toBe("'won''t'");
		expect(render(anyValueOf(table.note)).sql).toBe("''");
	});

	it('several relationships matching one column are tried in declaration order', () => {
		const out = fillDerivedColumns('participant', { communicationId: 'c1', roleId: 'r1' }, 'create', derived);
		const q = render(out.communicationKind);
		expect(q.sql).toBe(
			'coalesce((select "_parent"."kind" from "communications" as "_parent" where "_parent"."id" = $1), ' +
				`(select "_parent"."kind" from "participant_roles" as "_parent" where "_parent"."id" = $2), 'meeting')`,
		);
		expect(q.params).toEqual(['c1', 'r1']);
	});

	describe('a key that carries the tenant looks its parent up in it (KEY-1)', () => {
		// A tree: the parent is a row of the same table, so the subquery must not read the parent's columns as the row's.
		const nodes = pgTable('nodes', { id: uuid('id').primaryKey(), kind: kindColumn('kind').notNull(), parentId: uuid('parent_id'), parentKind: kindColumn('parent_kind'), tenantId: uuid('tenant_id').notNull() });
		const inTenant: DerivedColumn[] = [
			{
				key: 'parentKind',
				sources: [
					{
						fkKey: 'parentId', fkColumn: nodes.parentId, parentTable: nodes, parentId: nodes.id, parentValue: nodes.kind,
						tenant: { key: 'tenantId', column: nodes.tenantId, parentColumn: nodes.tenantId },
					},
				],
			},
		];
		const parent = 'coalesce((select "_parent"."kind" from "nodes" as "_parent" where "_parent"."id" = $1 and "_parent"."tenant_id" = ';

		it('create: the tenant the row was stamped with; one with none finds no parent', () => {
			const q = render(fillDerivedColumns('node', { parentId: 'n1', tenantId: 't1' }, 'create', inTenant).parentKind);
			expect(q.sql).toBe(`${parent}$2), 'meeting')`);
			expect(q.params).toEqual(['n1', 't1']);
			expect(render(fillDerivedColumns('node', { parentId: 'n1' }, 'create', inTenant).parentKind).params).toEqual(['n1', null]);
		});

		it("update: the row's own tenant, whatever the payload says", () => {
			const q = render(fillDerivedColumns('node', { parentId: 'n1', tenantId: 't2' }, 'update', inTenant).parentKind);
			expect(q.sql).toBe(`${parent}"nodes"."tenant_id"), 'meeting')`);
			expect(q.params).toEqual(['n1']);
		});
	});

	it('no foreign key named: nothing to fall back for, so an optional reference left empty leaves its column empty', () => {
		const out = fillDerivedColumns('participant', { communicationId: null }, 'create', derived);
		expect(render(out.communicationKind).sql).not.toContain("'meeting'");
	});

	it('an upsert names a parent as `excluded.<column>`: the value for a missing one only where that is set', () => {
		const excluded = { communicationId: sql`excluded.communication_id`, roleId: sql`excluded.role_id` };
		const communication = '(select "_parent"."kind" from "communications" as "_parent" where "_parent"."id" = excluded.communication_id)';
		const role = '(select "_parent"."kind" from "participant_roles" as "_parent" where "_parent"."id" = excluded.role_id)';
		// The lookup in each ELSE gives the CASE its type: of literals alone it is a text, which Postgres refuses beside a uuid or a number.
		expect(render(fillDerivedColumns('participant', excluded, 'update', derived).communicationKind).sql).toBe(
			`coalesce(${communication}, ${role}, ` +
				`case when excluded.communication_id is not null then 'meeting' else ${communication} end, ` +
				`case when excluded.role_id is not null then 'meeting' else ${role} end)`,
		);
	});

	it('anyValueOf has a value for every column the generator can print, and says so for one it does not know', () => {
		// Each column is built from the text the generator's renderer prints, for every field type the YAML takes.
		const variants: Record<string, object> = Object.fromEntries(FieldTypeSchema.options.map((type) => [type, { type }]));
		variants.choices = { type: 'enum', choices: ['open', 'won'] };
		variants.varchar = { type: 'string', max_length: 3 };
		variants.wall_clock = { type: 'datetime', timezone: false };
		const chains = deriveFieldFacts(variants as never, null).map((facts) => [facts.name, drizzlePostgresColumns.render(facts)] as const);
		const builders = Object.keys(pgCore);
		const columns = Object.fromEntries(
			chains.map(([name, { drizzleChain }]) => [name, new Function(...builders, `return ${drizzleChain}`)(...Object.values(pgCore))]),
		);
		const table = pgTable('every_type', columns as never) as unknown as Record<string, PgColumn>;
		// Every builder the renderer knows is among them.
		expect([...new Set(chains.map(([, column]) => column.drizzleType))].sort()).toEqual([...new Set(Object.values(DRIZZLE_IMPORT_MAP))].sort());
		for (const [name] of chains) expect(render(anyValueOf(table[name]!)).sql).not.toBe('');
		expect(render(anyValueOf(table.string_array!)).sql).toBe(`'{}'`);
		const point = pgTable('t', { at: line('at') });
		expect(() => anyValueOf(point.at as never)).toThrow('no value is known for a column of type PgLine');
	});

	it('a missing foreign key derives from NULL, which the column\'s NOT NULL refuses', () => {
		const out = fillDerivedColumns('participant', { roleId: 'r1' }, 'create', derived);
		expect(render(out.communicationKind).params).toEqual([null, 'r1']);
	});

	it('update: leaves the column alone while no foreign key it follows is in the payload', () => {
		const out = fillDerivedColumns('participant', { partyId: null }, 'update', derived);
		expect('communicationKind' in out).toBe(false);
	});

	it('update: re-derives when a foreign key changes, reading the other from the row', () => {
		const out = fillDerivedColumns('participant', { communicationId: 'c2' }, 'update', derived);
		const q = render(out.communicationKind);
		expect(q.sql).toBe(
			'coalesce((select "_parent"."kind" from "communications" as "_parent" where "_parent"."id" = $1), ' +
				`(select "_parent"."kind" from "participant_roles" as "_parent" where "_parent"."id" = "participants"."role_id"), 'meeting')`,
		);
		expect(q.params).toEqual(['c2']);
	});

	it('update: the column named without a foreign key changing is refused (M4)', () => {
		expect(() => fillDerivedColumns('participant', { communicationKind: 'email' }, 'update', derived)).toThrow(
			MatchColumnImmutableError,
		);
	});

	it('update: the column named with the foreign key changing is overwritten, not refused', () => {
		const out = fillDerivedColumns('participant', { communicationId: 'c2', communicationKind: 'email' }, 'update', derived);
		expect(typeof out.communicationKind).toBe('object');
	});
});

describe('BaseService — a child announces under both names (A11)', () => {
	interface Meeting {
		id: string;
		kind: 'meeting';
		occurredAt: number;
		title: string;
	}

	function recordingBus() {
		const published: Array<{ type: string; aggregateId: string; payload: { snapshot?: Record<string, unknown>; fieldName?: string } }> = [];
		return {
			published,
			publish: async (event: never) => void published.push(event),
			publishMany: async (events: never[]) => void published.push(...events),
		};
	}

	class ChildService extends BaseService<IBaseRepository<Meeting>, Meeting> {
		protected override requireRead(): void {
			this.access.require('meeting.read');
		}
		protected override entityName = 'meeting';
		protected override baseEntityName = 'communication';
		protected override baseSliceKeys: ReadonlySet<string> = new Set(['id', 'kind', 'occurredAt']);
		upserted(row: Meeting, created: boolean) {
			return this.emitUpserted({ row, created, changed: true }, undefined);
		}
	}

	const flat: Meeting = { id: 'm1', kind: 'meeting', occurredAt: 1, title: 'standup' };
	const repo = (over: Partial<IBaseRepository<Meeting>> = {}): IBaseRepository<Meeting> => ({
		findById: mock(async () => null),
		findByIds: mock(async () => []),
		list: mock(async () => []),
		count: mock(async () => 0),
		exists: mock(async () => false),
		create: mock(async () => flat),
		update: mock(async () => ({ ...flat, title: 'retro' })),
		delete: mock(async () => flat),
		// The child's repository answers with the FLAT row; a table-only one would make every base field look changed.
		findForWrite: mock(async () => flat),
		tenantOf: () => undefined,
		isTenantItself: false,
		isDeleted: () => false, isEncrypted: () => false,
		transaction: async (fn) => fn({}),
		...over,
	});
	const make = () => {
		const bus = recordingBus();
		const service = new ChildService(repo());
		(service as unknown as { eventBus: unknown }).eventBus = bus;
		return { bus, service };
	};
	const types = (bus: ReturnType<typeof recordingBus>) => bus.published.map((e) => e.type).sort();

	it('create: the flat snapshot under the child, the base\'s slice under the base', async () => {
		const { bus, service } = make();
		await service['createRow']({ title: 'standup' });
		expect(types(bus)).toEqual(['communication.created', 'meeting.created']);
		expect(bus.published.find((e) => e.type === 'meeting.created')!.payload.snapshot).toEqual({
			kind: 'meeting',
			occurredAt: 1,
			title: 'standup',
		});
		expect(bus.published.find((e) => e.type === 'communication.created')!.payload.snapshot).toEqual({
			kind: 'meeting',
			occurredAt: 1,
		});
	});

	it('update: diffs against the FLAT row read before the write, so unchanged base fields are not announced', async () => {
		const { bus, service } = make();
		await service['updateRow']('m1', { title: 'retro' });
		expect(types(bus)).toEqual(['communication.updated', 'meeting.field_changed', 'meeting.updated']);
		expect(bus.published.find((e) => e.type === 'meeting.field_changed')!.payload.fieldName).toBe('title');
	});

	it('delete: both names, no snapshot', async () => {
		const { bus, service } = make();
		await service['deleteRow']('m1');
		expect(types(bus)).toEqual(['communication.deleted', 'meeting.deleted']);
	});

	it('upsert: created / updated from the flag under both names, and no per-field events', async () => {
		const { bus, service } = make();
		await service.upserted(flat, true);
		await service.upserted(flat, false);
		expect(types(bus)).toEqual([
			'communication.created',
			'communication.updated',
			'meeting.created',
			'meeting.updated',
		]);
	});

	it('a service with no base announces under its own name only', async () => {
		class PlainService extends BaseService<IBaseRepository<Meeting>, Meeting> {
			protected override requireRead(): void {
				this.access.require('meeting.read');
			}
			protected override entityName = 'meeting';
		}
		const bus = recordingBus();
		const service = new PlainService(repo());
		(service as unknown as { eventBus: unknown }).eventBus = bus;
		await service['createRow']({});
		await service['deleteRow']('m1');
		expect(types(bus)).toEqual(['meeting.created', 'meeting.deleted']);
	});
});
