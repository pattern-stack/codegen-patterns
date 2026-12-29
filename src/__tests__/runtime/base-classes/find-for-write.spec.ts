/**
 * `findForWrite` and `update`: which statements go out, in which order (LAYER-3, VERSION-1). That the order holds beside
 * another session, and what each refusal says, is `test/scaffold/tests/versions.test.ts`'s, on Postgres.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

import { BaseRepository, type BehaviorConfig } from '../../../../runtime/base-classes/base-repository';
import { fillDerivedColumns } from '../../../../runtime/base-classes/inheritance';
import { UNSCOPED } from '../../../../runtime/base-classes/scope-filters';
import type { VersionTree } from '../../../../runtime/base-classes/versions';
import { runPinned } from '../../_pinned-tools';

const lists = pgTable('lists', { id: uuid('id').primaryKey(), deletedAt: timestamp('deleted_at') });
const versions = pgTable('versions', {
	id: uuid('id').primaryKey(),
	listId: uuid('list_id'),
	number: integer('number').unique(),
	code: text('code').unique(),
	label: text('label'),
	currency: text('currency'),
	frozenAt: timestamp('frozen_at'),
	liveFrom: timestamp('live_from'),
	liveUntil: timestamp('live_until'),
});
const lines = pgTable('lines', { id: uuid('id').primaryKey(), versionId: uuid('version_id'), price: text('price') });

const trashable = pgTable('trashable', { id: uuid('id').primaryKey(), versionId: uuid('version_id'), deletedAt: timestamp('deleted_at') });

const tree: VersionTree = {
	entity: 'version',
	table: versions,
	timestamps: false,
	owner: { entity: 'list', table: lists, key: 'listId' },
	parts: [{ entity: 'line', table: lines, key: 'versionId', of: versions, refs: [], timestamps: false }],
};
const OWN: BehaviorConfig = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false };
const ownerScope = { table: versions, key: 'versionId', scope: { ...UNSCOPED, softDelete: false } };

/** A driver that answers every statement with one row (`rows: false`, with none), and says what each was. */
function repository<T extends typeof lines | typeof versions>(table: T, behaviors: BehaviorConfig, rows = true) {
	const sent: string[] = [];
	const query = async (config: { text: string } | string) => {
		const sql = typeof config === 'string' ? config : config.text;
		sent.push(sql);
		if (!rows) return { rows: [] };
		// Every column empty but the id: a version that is a draft.
		const columns = /^select (.*?) from/.exec(sql)?.[1] ?? '';
		return { rows: [columns.split(', ').map((column) => (column.endsWith('"id"') ? 'x' : null))] };
	};
	class Repository extends BaseRepository<Record<string, unknown>, T, never> {
		readonly table = table;
		protected override readonly behaviors = behaviors;
		/** A write added by hand, through `changing()`. */
		purge(id: string): Promise<string | null> {
			return this.changing({ kind: 'delete', id }, undefined, async () => 'ran');
		}
	}
	const db = drizzle({ client: { query } as never });
	return { repository: new Repository(db as never), db: db as never, sent };
}

/** The statement's verb, the table it is about, and the lock it takes. */
const said = (sql: string) => {
	const [, verb, table] = /^(select|update|delete).*?"(lists|versions|lines)"(?! *\.)/.exec(sql.replace(/^select .*? from/, 'select from')) ?? [];
	return [verb, table, / for (.+)$/.exec(sql)?.[1]].filter(Boolean).join(' ');
};

describe('the locked read before an update', () => {
	it('of a part under no version is one statement, whatever the update names: `update` asks about the owner', async () => {
		const { repository: rows, db, sent } = repository(lines, { ...OWN, ownerScope });
		await rows.findForWrite('x', { versionId: 'v', price: '1' }, db);
		expect(sent.map(said)).toEqual(['select lines no key update']);
		sent.length = 0;
		// The one row this driver answers with is 'x': a version the caller can read.
		await rows.update('x', { versionId: 'x', price: '1' }, db);
		expect(sent.map(said)).toEqual(['select versions', 'update lines']);
	});

	it('of a part under a version asks about the owner it names, then locks the version, then the part', async () => {
		const { repository: rows, db, sent } = repository(lines, { ...OWN, ownerScope, version: tree });
		await rows.findForWrite('x', { versionId: 'x', price: '1' }, db);
		expect(sent.map(said)).toEqual([
			'select versions', // may the caller read the owner?
			'select lines share of "versions"', // the version the part is under, joined up from it
			'select versions', // the version it is to be under
			'select lines no key update',
		]);
	});

	it('of a version itself: the guard locks it as strongly as the update will, so no lock is raised; for its label alone nothing is asked', async () => {
		const { repository: rows, db, sent } = repository(versions, { ...OWN, version: tree });
		await rows.findForWrite('x', { label: 'Spring' }, db);
		expect(sent.map(said)).toEqual(['select versions no key update']);
		sent.length = 0;
		await rows.findForWrite('x', { currency: 'USD' }, db);
		expect(sent.map(said)).toEqual(['select versions no key update', 'select versions no key update']);
		sent.length = 0;
		await rows.findForWrite('x', { code: 'a' }, db);
		expect(sent.map(said)).toEqual(['select versions update', 'select versions update']);
	});
});

describe('the lock, where a column of a unique is derived (`match:`)', () => {
	const groups = pgTable('groups', { id: uuid('id').primaryKey(), kind: text('kind') });
	const members = pgTable('members', { id: uuid('id').primaryKey(), groupId: uuid('group_id'), kind: text('kind'), name: text('name') }, (t) => [unique().on(t.id, t.kind)]);
	const source = { fkKey: 'groupId', fkColumn: members.groupId, parentTable: groups, parentId: groups.id, parentValue: groups.kind };

	it('is the strongest one when the update names what it is derived from', async () => {
		const sent: string[] = [];
		const query = async ({ text: sql }: { text: string }) => (sent.push(sql), { rows: [] });
		class Members extends BaseRepository<Record<string, unknown>, typeof members, never> {
			readonly table = members;
			protected override deriveColumns(data: Record<string, unknown>, mode: 'create' | 'update') {
				return fillDerivedColumns('member', data, mode, [{ key: 'kind', sources: [source] }]);
			}
		}
		const db = drizzle({ client: { query } as never }) as never;
		const lockOf = async (input: Record<string, unknown>) => {
			sent.length = 0;
			await new Members(db).findForWrite('x', input, db);
			return / for (.+)$/.exec(sent[0]!)?.[1];
		};
		expect(await lockOf({ name: 'Ada' })).toBe('no key update');
		expect(await lockOf({ groupId: 'g' })).toBe('update');
		// An input that names the derived column itself is the update's to refuse, once the row is found.
		expect(await lockOf({ kind: 'other' })).toBe('update');
	});
});

describe('a guard that finds no row', () => {
	const DELETABLE: BehaviorConfig = { ...OWN, softDelete: true, version: tree };

	it('answers `null`, and the write is not sent: nothing holds the version, so a row back meanwhile could be frozen', async () => {
		const guard = 'select lines share of "versions"';
		const { repository: rows, db, sent } = repository(lines, { ...OWN, version: tree }, false);
		for (const change of [() => rows.update('x', { price: '1' }, db), () => rows.delete('x', db), () => rows.findForWrite('x', { price: '1' }, db)]) {
			sent.length = 0;
			expect(await change()).toBeNull();
			expect(sent.map(said)).toEqual([guard]);
		}
		// `restore`, on the table that soft-deletes.
		class Restorable extends BaseRepository<Record<string, unknown>, typeof trashable, never> {
			readonly table = trashable;
			protected override readonly behaviors = { ...DELETABLE, version: { ...tree, parts: [{ ...tree.parts[0]!, table: trashable }] } };
		}
		sent.length = 0;
		expect(await new Restorable(db).restore('x', db)).toBeNull();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain('for share of "versions"');
	});

	it('so too for the version’s own row, which is asked for itself', async () => {
		const { repository: rows, db, sent } = repository(versions, { ...OWN, version: tree }, false);
		for (const [change, guard] of [
			[() => rows.update('x', { currency: 'USD' }, db), 'select versions no key update'],
			[() => rows.findForWrite('x', { currency: 'USD' }, db), 'select versions no key update'],
			[() => rows.delete('x', db), 'select versions update'],
		] as const) {
			sent.length = 0;
			expect(await change()).toBeNull();
			expect(sent.map(said)).toEqual([guard]);
		}
	});

	it('does not run a write added by hand either', async () => {
		const { repository: rows, sent } = repository(lines, { ...OWN, version: tree }, false);
		expect(await rows.purge('x')).toBeNull();
		expect(sent.map(said).filter(Boolean)).toEqual(['select lines share of "versions"']);
	});

	it('still sends what it has nothing to ask about: a part that names no version, a label alone, a row under no version', async () => {
		const under = repository(lines, { ...OWN, version: tree }, false);
		await under.repository.create({ price: '1' }, under.db);
		expect(under.sent).toHaveLength(1);
		expect(under.sent[0]).toStartWith('insert into "lines"');
		const version = repository(versions, { ...OWN, version: tree }, false);
		expect(await version.repository.update('x', { label: 'Spring' }, version.db)).toBeNull();
		expect(version.sent.map(said)).toEqual(['update versions']);
		const free = repository(lines, OWN, false);
		expect(await free.repository.delete('x', free.db)).toBeNull();
		expect(free.sent.map(said)).toEqual(['delete lines']);
	});
});

describe('the compiler says which answers can be `null`', () => {
	const REPO = resolve(import.meta.dir, '../../../..');
	const TMP = join(REPO, 'test', 'tmp', 'changing-types-tsc');
	afterAll(() => rmSync(TMP, { recursive: true, force: true }));

	it('a change by id can, a new row and a list of them can’t, and a list of changes by id is no call at all', () => {
		mkdirSync(TMP, { recursive: true });
		writeFileSync(
			join(TMP, 'rows.ts'),
			`import type { PgTable } from 'drizzle-orm/pg-core';
import { BaseRepository } from '../../../runtime/base-classes/base-repository';
export abstract class Rows extends BaseRepository<{ id: string }, PgTable, never> {
  async byId(): Promise<string> {
    const answer = await this.changing({ kind: 'delete', id: 'x' }, undefined, async () => 'ran');
    // @ts-expect-error the row may not be there, and then nothing ran
    answer.length;
    return answer === null ? 'no row' : answer;
  }
  async added(): Promise<string> {
    const one: string = await this.changing({ kind: 'create', input: {} }, undefined, async () => 'ran');
    const some: string = await this.changing([{ kind: 'create', input: {} }], undefined, async () => 'ran');
    return one + some;
  }
  async listed(): Promise<void> {
    // @ts-expect-error one missing row would leave the others unsaid
    await this.changing([{ kind: 'delete', id: 'x' }], undefined, async () => 'ran');
  }
}
`,
		);
		writeFileSync(
			join(TMP, 'tsconfig.json'),
			JSON.stringify({ extends: '../../../tsconfig.build.json', compilerOptions: { noEmit: true, declaration: false, sourceMap: false }, include: ['rows.ts'], exclude: [] }),
		);
		const { code, output } = runPinned('tsc', ['-p', TMP], { cwd: REPO });
		expect(output.split('\n').filter((line) => line.includes('error TS'))).toEqual([]);
		expect(code).toBe(0);
	}, 60_000);
});
