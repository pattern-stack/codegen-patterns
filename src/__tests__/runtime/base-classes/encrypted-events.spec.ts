/**
 * An encrypted column stays out of a write's events (USER-1, LAYER-3): no snapshot has it, and a change of it is no event.
 * Over real Drizzle tables, because a row's property alone doesn't say what its column stores.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as pg from 'drizzle-orm/pg-core';
import { boolean, date, foreignKey, integer, jsonb, numeric, pgTable, text, timestamp, uuid, type PgTable } from 'drizzle-orm/pg-core';

import { BaseRepository } from '../../../../runtime/base-classes/base-repository';
import { BaseService } from '../../../../runtime/base-classes/base-service';
import { isEncrypted } from '../../../../runtime/base-classes/encrypted';
import { isEncryptedKey } from '../../../../runtime/base-classes/table-columns';
import type { DomainEvent } from '../../../../runtime/subsystems/events/event-bus.protocol';
import { DEFAULT_CODEGEN_CONFIG } from '../../../config/project-config';
import { camelCase } from '../../../config/file-naming';
import { encryptedOf } from '../../../derived/api/encrypted';
import { deriveFieldFacts } from '../../../derived/columns/fields';
import { fieldColumn } from '../../../derived/tables/columns';
import { columnRendererFor } from '../../../targets/columns';

type Row = Record<string, unknown> & { id: string };

/** A service over `table` whose one row goes from `before` to `after`, and what it published. */
function serviceOver(table: PgTable, before: Row, after: Row, base?: { name: string; keys: string[] }) {
	const events: DomainEvent[] = [];
	class Repository extends BaseRepository<Row, PgTable, never> {
		protected readonly table = table;
		override create = async () => after;
		override update = async () => after;
		override delete = async () => before;
		override findForWrite = async () => before;
		override transaction = async <T>(fn: (tx: never) => Promise<T>) => fn({} as never);
	}
	class Service extends BaseService<Repository, Row> {
		protected override entityName = 'grant';
		protected override requireRead(): void {
			this.access.require('grant.read');
		}
		protected override baseEntityName = base?.name;
		protected override baseSliceKeys = base && new Set(base.keys);
		protected override eventBus = { publishMany: async (published: DomainEvent[]) => void events.push(...published) };
		/** As the generated upsert and a version's operation do it, and a method written by hand. */
		upsert = (created: boolean) => this.emitUpserted({ row: after, created, changed: true }, undefined);
		publishVersion = () => this.recordWrite('updated', after, undefined, undefined);
		byHand = (row: Row, was: Row) => this.recordWrite('updated', row, was, undefined);
	}
	const service = new Service(new Repository({} as never));
	const snapshot = (type: string) => events.find((e) => e.type === type)?.payload['snapshot'];
	const changes = (entity = 'grant') => events.filter((e) => e.type === `${entity}.field_changed`).map((e) => e.payload);
	return { service, events, snapshot, changes };
}

const grants = pgTable('grants', {
	id: uuid('id').primaryKey(),
	label: text('label'),
	accessTokenEncrypted: text('access_token_encrypted'),
	keysEncrypted: jsonb('keys_encrypted'),
	pinsEncrypted: text('pins_encrypted').array(),
	isEncrypted: boolean('is_encrypted'),
	dateEncrypted: date('date_encrypted', { mode: 'string' }),
	lastEncrypted: timestamp('last_encrypted'),
	shareEncrypted: numeric('share_encrypted'),
	timesEncrypted: integer('times_encrypted'),
});
const before: Row = {
	id: 'g1',
	label: 'a',
	accessTokenEncrypted: 'CIPHER-old',
	keysEncrypted: { k: 'CIPHER-old' },
	pinsEncrypted: ['CIPHER-old'],
	isEncrypted: null,
	dateEncrypted: null,
	lastEncrypted: null,
	shareEncrypted: null,
	timesEncrypted: null,
};
const after: Row = {
	id: 'g1',
	label: 'b',
	accessTokenEncrypted: 'CIPHER-new',
	keysEncrypted: { k: 'CIPHER-new' },
	pinsEncrypted: ['CIPHER-new'],
	isEncrypted: true,
	dateEncrypted: '2026-01-02',
	lastEncrypted: new Date(0),
	shareEncrypted: '0.5',
	timesEncrypted: 2,
};
/** What says something about the ciphertext and is none. */
const rest = { label: 'b', isEncrypted: true, dateEncrypted: '2026-01-02', lastEncrypted: new Date(0), shareEncrypted: '0.5', timesEncrypted: 2 };

describe('an encrypted column stays out of a write’s events', () => {
	it('a create: the snapshot has the rest of the row', async () => {
		const h = serviceOver(grants, before, after);
		await h.service['createRow']({});
		expect(h.snapshot('grant.created')).toEqual(rest);
	});

	it('an update: no snapshot of it and no change of it, and every other change with its old value', async () => {
		const h = serviceOver(grants, before, after);
		await h.service['updateRow']('g1', { label: 'b' });
		expect(h.snapshot('grant.updated')).toEqual(rest);
		expect(h.changes()).toEqual(Object.entries(rest).map(([fieldName, newValue]) => ({ fieldName, oldValue: before[fieldName], newValue })));
		expect(JSON.stringify(h.events)).not.toContain('CIPHER');
	});

	it('an update of nothing else is still an update, whichever side is empty', async () => {
		for (const [was, is] of [[null, 'CIPHER'], ['CIPHER', null], ['CIPHER-old', 'CIPHER']]) {
			const h = serviceOver(grants, { ...after, accessTokenEncrypted: was }, { ...after, accessTokenEncrypted: is });
			await h.service['updateRow']('g1', { accessTokenEncrypted: is });
			expect(h.events.map((e) => e.type)).toEqual(['grant.updated']);
			expect(h.snapshot('grant.updated')).toEqual(rest);
		}
	});

	it("an upsert, a version's operation and a method written by hand", async () => {
		const h = serviceOver(grants, before, after);
		await h.service.upsert(true);
		await h.service.upsert(false);
		await h.service.publishVersion();
		await h.service.byHand(after, before);
		expect(h.events.filter((e) => e.payload['snapshot'] !== undefined)).toHaveLength(4);
		expect(JSON.stringify(h.events)).not.toContain('CIPHER');
	});

	it('a row with more than the table has: the name alone decides', async () => {
		const h = serviceOver(grants, before, after);
		await h.service.byHand({ ...after, ownerPinEncrypted: 'CIPHER', ownerName: 'Ada' }, { ...after, ownerPinEncrypted: 'CIPHER-old' });
		expect(h.snapshot('grant.updated')).toEqual({ ...rest, ownerName: 'Ada' });
		expect(h.changes().map((c) => c['fieldName'])).toEqual(['ownerName']);
	});

	it("a table written by hand: the column's own name counts as the property does", async () => {
		const table = pgTable('grants', { id: uuid('id').primaryKey(), token: text('token_encrypted'), keyEncrypted: text('key') });
		const h = serviceOver(table, before, { id: 'g1', token: 'CIPHER', keyEncrypted: 'CIPHER' });
		await h.service['createRow']({});
		expect(h.snapshot('grant.created')).toEqual({});
	});
});

describe("a family child's base columns", () => {
	const parties = pgTable('parties', {
		id: uuid('id').primaryKey(),
		kind: text('kind'),
		pinEncrypted: text('pin_encrypted'),
		isEncrypted: boolean('is_encrypted'),
	});
	const was: Row = { id: 'p1', kind: 'person', pinEncrypted: 'CIPHER-old', isEncrypted: null, name: 'Ada', keyEncrypted: 'CIPHER-old' };
	const is: Row = { ...was, pinEncrypted: 'CIPHER-new', isEncrypted: true, name: 'Eve', keyEncrypted: 'CIPHER-new' };
	const own = { name: text('name'), keyEncrypted: text('key_encrypted') };
	const TABLES: Record<string, PgTable> = {
		'by its id': pgTable('people', { id: uuid('id').primaryKey().references(() => parties.id), ...own }),
		'by its id and kind': pgTable('people', { id: uuid('id').primaryKey(), kind: text('kind'), ...own }, (t) => [
			foreignKey({ columns: [t.id, t.kind], foreignColumns: [parties.id, parties.kind] }),
		]),
	};
	for (const [name, people] of Object.entries(TABLES)) {
		it(`are asked of its base's table, found ${name}`, async () => {
			const h = serviceOver(people, was, is, { name: 'party', keys: ['id', 'kind', 'pinEncrypted', 'isEncrypted'] });
			await h.service['updateRow']('p1', { name: 'Eve' });
			expect(h.snapshot('grant.updated')).toEqual({ kind: 'person', isEncrypted: true, name: 'Eve' });
			expect(h.snapshot('party.updated')).toEqual({ kind: 'person', isEncrypted: true });
			expect(h.changes().map((c) => c['fieldName'])).toEqual(['isEncrypted', 'name']);
			expect(h.changes('party')).toEqual([{ fieldName: 'isEncrypted', oldValue: null, newValue: true }]);
			expect(JSON.stringify(h.events)).not.toContain('CIPHER');
		});
	}

	it("are found by a name of one letter, and by the base's own column name: in none of the four events", async () => {
		const bases = pgTable('bases', { id: uuid('id').primaryKey(), keyAEncrypted: text('key_a_encrypted'), token: text('token_encrypted'), note: text('note') });
		const kinds = pgTable('kinds', { id: uuid('id').primaryKey().references(() => bases.id) });
		const old: Row = { id: 'k1', keyAEncrypted: 'CIPHER-old', token: 'CIPHER-old', note: 'a' };
		const h = serviceOver(kinds, old, { ...old, keyAEncrypted: 'CIPHER-new', token: 'CIPHER-new', note: 'b' }, { name: 'base', keys: ['keyAEncrypted', 'token', 'note'] });
		await h.service['updateRow']('k1', { note: 'b' });
		expect(h.events.map((e) => e.type)).toEqual(['grant.updated', 'base.updated', 'grant.field_changed', 'base.field_changed']);
		expect(h.changes('base')).toEqual([{ fieldName: 'note', oldValue: 'a', newValue: 'b' }]);
		expect(JSON.stringify(h.events)).not.toContain('CIPHER');
	});

	it("are the base's: another table the child refers to doesn't answer for them", async () => {
		const cards = pgTable('cards', { id: uuid('id').primaryKey(), pinEncrypted: boolean('pin_encrypted') });
		const people = pgTable('people', { id: uuid('id').primaryKey(), cardId: uuid('card_id') }, (t) => [
			foreignKey({ columns: [t.cardId], foreignColumns: [cards.id] }),
			foreignKey({ columns: [t.id], foreignColumns: [parties.id] }),
		]);
		expect(isEncryptedKey(people, 'pinEncrypted')).toBe(true);
	});
});

describe('the runtime and the generator say the same of every column', () => {
	const HOLDS: Record<string, boolean> = {
		string: true, json: true, string_array: true, uuid: true, enum: true,
		boolean: false, integer: false, decimal: false, date: false, datetime: false,
	};
	const NAMES: Record<string, boolean> = {
		blob_encrypted: true, blobEncrypted: true, BLOB_ENCRYPTED: true, blob__encrypted: true, blob_a_encrypted: true, blobAEncrypted: true,
		blobURLEncrypted: true, blobENCRYPTED: true,
		encrypted: false, _encrypted: false, Encrypted: false, encrypted_at: false, unencrypted: false,
	};
	const { render } = columnRendererFor(DEFAULT_CODEGEN_CONFIG.target, 'test');
	/** The printed builder, made: an enum column calls its own `pgEnum`. */
	const build = (chain: string) =>
		new Function(...Object.keys(pg), `return ${chain.replace(/^\w+Enum\(/, "pgEnum('e', ['a'])(")}`)(...Object.values(pg));

	it('and so does the SQL that cleans the stored events (CHANGELOG.md), of a name as an event has it', () => {
		const patterns = [...readFileSync(join(import.meta.dir, '../../../../CHANGELOG.md'), 'utf8').matchAll(/WHERE c\.key ~ '([^']+)'/g)].map((m) => m[1]!);
		expect(patterns).toHaveLength(2);
		for (const pattern of patterns) {
			for (const [name, named] of Object.entries(NAMES)) {
				for (const key of [name, camelCase(name)]) expect([key, new RegExp(pattern).test(key)]).toEqual([key, isEncrypted(key, 'string')]);
				expect([name, new RegExp(pattern).test(camelCase(name))]).toEqual([name, named]);
			}
		}
	});

	for (const [type, holds] of Object.entries(HOLDS)) {
		it(type, () => {
			for (const [name, named] of Object.entries(NAMES)) {
				const field = { type, nullable: true, ...(type === 'enum' ? { choices: ['a'] } : {}) };
				const [facts] = deriveFieldFacts({ [name]: field }, 'widget', null);
				const column = fieldColumn(facts!);
				const table = pgTable('widgets', { id: uuid('id'), [column.prop]: build(render(facts!).drizzleChain) });
				expect([name, isEncryptedKey(table, column.prop)]).toEqual([name, holds && named]);
				expect([name, encryptedOf([column]).length === 1]).toEqual([name, holds && named]);
			}
		});
	}
});
