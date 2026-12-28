/**
 * LAYER-3 — a write and its events, in `BaseService`: which transaction they share, that an event which cannot be written
 * fails the write, and the one rule for a row that isn't there. No database: the repository and the bus record the handle
 * each call was given. `test/scaffold/tests/service-events.test.ts` holds the same over Postgres.
 */
import { describe, expect, it } from 'bun:test';

import { testAccess } from '../../../../runtime/access/testing';
import {
	BaseService,
	type IBaseRepository,
	type ServiceEventBus,
	type TypedEventOptions,
	type TypedWriteEvents,
	type WriteEvent,
} from '../../../../runtime/base-classes/base-service';
import { NotFoundError } from '../../../../runtime/errors';
import type { DomainEvent } from '../../../../runtime/subsystems/events/event-bus.protocol';
import { SYSTEM_ACTOR_ID, systemActor, withAllTenants, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { MissingTenantIdError } from '../../../../runtime/subsystems/events/events-errors';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';
import { TypedEventBus } from '../../../../runtime/subsystems/events/generated/bus';

interface Contact {
	id: string;
	name: string;
}
const ADA: Contact = { id: 'c1', name: 'Ada' };
const OPENED = { opened: true };

/** Every call, in order, with the handle it ran on; and what happened to the transaction the repository opened. */
function harness(over: { row?: Contact | null; failBus?: boolean; typed?: readonly WriteEvent[]; lifecycle?: boolean; bus?: boolean; isTenantItself?: boolean } = {}) {
	const row = over.row === undefined ? ADA : over.row;
	const calls: { call: string; tx: unknown }[] = [];
	const events: DomainEvent[] = [];
	const typed: { write: string; options: unknown; actorId: string | null }[] = [];
	let transactions: string[] = [];
	const on = (call: string, tx: unknown) => void calls.push({ call, tx });
	const never = (name: string) => async () => {
		throw new Error(`${name} is not a write's read`);
	};
	const repository: IBaseRepository<Contact> = {
		findById: never('findById'),
		findByIds: never('findByIds'),
		list: never('list'),
		count: never('count'),
		exists: never('exists'),
		create: async (input, tx) => (on('create', tx), { ...ADA, ...input }),
		update: async (_id, input, tx) => (on('update', tx), row && { ...row, ...input }),
		delete: async (_id, tx) => (on('delete', tx), row),
		findForWrite: async (_id, _input, tx) => (on('findForWrite', tx), row),
		// The tenant's own table answers a row's id.
		tenantOf: (written) => (over.isTenantItself ? written.id : (written as { tenantId?: string }).tenantId),
		isTenantItself: over.isTenantItself ?? false,
		isDeleted: () => false, isEncrypted: () => false,
		transaction: async (fn) => {
			transactions.push('open');
			try {
				const result = await fn(OPENED);
				transactions.push('commit');
				return result;
			} catch (err) {
				transactions.push('rollback');
				throw err;
			}
		},
	};
	const bus: ServiceEventBus = {
		publishMany: async (published, tx) => {
			on('publishMany', tx);
			if (over.failBus) throw new Error('the outbox is gone');
			events.push(...published);
		},
	};
	const record = (write: string) => async (entity: Contact, options: { tx?: unknown }, actorId: string | null) => {
		on(`typed ${write}`, options.tx);
		typed.push({ write, options, actorId });
		expect(entity.id).toBe('c1');
	};
	class ContactService extends BaseService<IBaseRepository<Contact>, Contact> {
		protected override entityName = 'contact';
		protected override entityLabel = 'Contact';
		protected override requireRead(): void {
			this.access.require('contact.read');
		}
		protected override eventBus = over.bus === false ? null : bus;
		protected override emitLifecycleEvents = over.lifecycle ?? true;
		protected override readonly typedWriteEvents = Object.fromEntries(
			(over.typed ?? []).map((w) => [w, record(w)]),
		) as TypedWriteEvents<Contact>;
		/** As the generated `upsertByNaturalKey` does it. */
		upsert(input: Partial<Contact>, tx?: unknown, said = { created: true, changed: true }) {
			return this.writing(tx, async (handle) => {
				const written = await this.repository.create(input, handle);
				await this.emitUpserted({ row: written, ...said }, handle);
				return written;
			}, ['created', 'updated']);
		}
	}
	return { service: new ContactService(repository), calls, events, typed, transactions: () => transactions };
}

type Service = ReturnType<typeof harness>['service'];
/** Every way a service writes, and the statement it makes. */
const WRITES: Record<string, { run: (s: Service, tx?: unknown) => Promise<unknown>; events: string[] }> = {
	create: { run: (s, tx) => s['createRow']({ name: 'Ada' }, tx), events: ['contact.created'] },
	update: { run: (s, tx) => s['updateRow']('c1', { name: 'Ada L.' }, tx), events: ['contact.updated', 'contact.field_changed'] },
	delete: { run: (s, tx) => s['deleteRow']('c1', tx), events: ['contact.deleted'] },
	upsert: { run: (s, tx) => s.upsert({ name: 'Ada' }, tx), events: ['contact.created'] },
};

describe('the transaction a write runs in', () => {
	for (const [name, write] of Object.entries(WRITES)) {
		it(`${name}: with nothing to record, none is opened and the statement gets no handle`, async () => {
			const h = harness({ bus: false });
			await write.run(h.service);
			expect(h.transactions()).toEqual([]);
			expect(h.calls).toHaveLength(1);
			expect(h.calls[0]!.tx).toBeUndefined();
		});

		it(`${name}: with a bus, one is opened and every statement and publish gets its handle`, async () => {
			const h = harness();
			await write.run(h.service);
			expect(h.transactions()).toEqual(['open', 'commit']);
			expect(h.calls.length).toBeGreaterThan(1);
			for (const { call, tx } of h.calls) expect({ call, tx }).toEqual({ call, tx: OPENED });
			expect(h.events.map((e) => e.type)).toEqual(write.events);
		});

		it(`${name}: a caller's transaction is used as it is`, async () => {
			const h = harness();
			const mine = { mine: true };
			await write.run(h.service, mine);
			expect(h.transactions()).toEqual([]);
			for (const { call, tx } of h.calls) expect({ call, tx }).toEqual({ call, tx: mine });
		});

		it(`${name}: an event that cannot be written fails the write, and rolls it back`, async () => {
			const h = harness({ failBus: true });
			await expect(write.run(h.service)).rejects.toThrow('the outbox is gone');
			expect(h.transactions()).toEqual(['open', 'rollback']);
		});
	}
});

describe("a `null` transaction is none", () => {
	for (const [name, write] of Object.entries(WRITES)) {
		it(`${name}: one is opened, as with no argument, so an event that cannot be written still takes the row with it`, async () => {
			const h = harness({ failBus: true });
			await expect(write.run(h.service, null)).rejects.toThrow('the outbox is gone');
			expect(h.transactions()).toEqual(['open', 'rollback']);
		});
	}
});

describe('whose event it is, under `events.multi_tenant: true`', () => {
	/** The tenants of what `run` records, on the real memory bus. */
	async function tenantsOf(
		requester: RequesterContext | null,
		run: (s: Service) => Promise<unknown>,
		all: boolean,
		{ multiTenant = true, h = harness({ typed: ['created'] }) } = {},
	) {
		const bus = new MemoryEventBus(testAccess(), { backend: 'memory', multiTenant });
		const declared = new TypedEventBus(bus, multiTenant);
		Object.assign(h.service, {
			eventBus: bus,
			typedWriteEvents: {
				created: (row: Contact, options: TypedEventOptions) =>
					declared.publish('contact_created', row.id, { accountId: null, contactId: row.id, createdBy: 'u1' }, options),
			},
		});
		const write = () => (all ? withAllTenants(() => run(h.service)) : run(h.service));
		await (requester ? withRequester(requester, write) : write());
		return bus.publishedEvents.map((e) => [e.type, e.metadata?.tenantId]);
	}
	const create = (s: Service) => s['createRow']({ name: 'Ada', tenantId: 't2' } as Partial<Contact>);

	it('inside withAllTenants, the tenant of the row a create named, not the caller’s, for both kinds of event', async () => {
		const theirs = [['contact.created', 't2'], ['contact_created', 't2']];
		expect(await tenantsOf({ userId: 'admin', tenantId: 't1' }, create, true)).toEqual(theirs);
		// An admin with no tenant of their own.
		expect(await tenantsOf({ userId: 'admin' }, create, true)).toEqual(theirs);
	});

	it('an upsert there too', async () => {
		const upsert = (s: Service) => s.upsert({ name: 'Ada', tenantId: 't2' } as Partial<Contact>);
		expect(await tenantsOf({ userId: 'admin', tenantId: 't1' }, upsert, true)).toEqual([['contact.created', 't2'], ['contact_created', 't2']]);
	});

	const untenanted = (s: Service) => s['createRow']({ name: 'Ada' });

	// ACCESS-2b-1: the row belongs to none, so its events do. Without this a nightly job couldn't write a `rate`.
	it.each([
		["a schedule's job, a tick's handler or a scheduled sync", systemActor(undefined), false],
		['a person in no workspace', { userId: 'u1', roles: [] }, false],
		['nobody at all, in a script', null, false],
		['an admin with no tenant of their own, over every tenant', { userId: 'admin' }, true],
	] as Array<[string, RequesterContext | null, boolean]>)('a row of an entity with no tenant, written by %s: the null partition’s', async (_who, requester, all) => {
		expect(await tenantsOf(requester, untenanted, all)).toEqual([['contact.created', null], ['contact_created', null]]);
	});

	it('and who wrote it is still the caller: the publish alone is in the null partition', async () => {
		const h = harness({ typed: ['created'] });
		await withRequester(systemActor(undefined), () => h.service['createRow']({ name: 'Ada' }));
		expect(h.typed).toEqual([{ write: 'created', options: { tx: OPENED, metadata: { userId: SYSTEM_ACTOR_ID } }, actorId: null }]);
	});

	it('a row that HAS a tenant, by a requester who names none: still refused, and rolled back', async () => {
		const h = harness({ typed: ['created'] });
		const refused = await tenantsOf(systemActor(undefined), create, false, { h }).then(() => null, (err: unknown) => err);
		expect(refused).toBeInstanceOf(MissingTenantIdError);
		expect(h.transactions()).toEqual(['open', 'rollback']);
	});

	it('with the option off nothing is stamped on it, so no handler and no job moves', async () => {
		expect(await tenantsOf(systemActor(undefined), untenanted, false, { multiTenant: false })).toEqual([['contact.created', undefined], ['contact_created', undefined]]);
	});

	it('a row of an entity with no tenant, there: the caller’s', async () => {
		expect(await tenantsOf({ userId: 'admin', tenantId: 't1' }, untenanted, true)).toEqual([['contact.created', 't1'], ['contact_created', 't1']]);
	});

	// TEN-2: a row of the tenant's own table is a tenant, so the caller's is never its own when it is new.
	it.each([
		['a member of another household', { userId: 'u1', tenantId: 't1' }, false],
		['a person in none yet', { userId: 'u1', roles: [] }, false],
		['somebody in no tenant', { userId: 'u1', tenantId: null }, false],
		['the app itself', systemActor(undefined), false],
		['nobody at all, in a script', null, false],
		['an admin over every tenant', { userId: 'admin', tenantId: 't1' }, true],
	] as Array<[string, RequesterContext | null, boolean]>)('a new household, made by %s: its own', async (_who, requester, all) => {
		const h = harness({ typed: ['created'], isTenantItself: true });
		expect(await tenantsOf(requester, untenanted, all, { h })).toEqual([['contact.created', 'c1'], ['contact_created', 'c1']]);
		expect(h.typed.map(({ actorId }) => actorId)).toEqual(h.typed.map(() => requester?.userId ?? null));
	});

	it('anywhere else, the caller’s, which is the row’s', async () => {
		expect(await tenantsOf({ userId: 'u1', tenantId: 't2' }, create, false)).toEqual([['contact.created', 't2'], ['contact_created', 't2']]);
	});
});

describe('what an upsert publishes (IMPORT-1)', () => {
	const typedBoth = { typed: ['created', 'updated'] as const };

	it('an unchanged row publishes nothing, on either bus', async () => {
		const h = harness(typedBoth);
		await h.service.upsert({ name: 'Ada' }, undefined, { created: false, changed: false });
		expect(h.events).toEqual([]);
		expect(h.typed).toEqual([]);
		expect(h.calls.map(({ call }) => call)).toEqual(['create']);
	});

	it('a changed row that is soft-deleted records the lifecycle event, and not the declared one', async () => {
		const h = harness(typedBoth);
		Object.assign(h.service['repository'], { isDeleted: () => true });
		await h.service.upsert({ name: 'Ada' }, undefined, { created: false, changed: true });
		expect(h.events.map(({ type }) => type)).toEqual(['contact.updated']);
		expect(h.typed).toEqual([]);
	});
});

describe('the typed event', () => {
	for (const [name, write] of [['create', 'created'], ['update', 'updated'], ['delete', 'deleted']] as const) {
		it(`${name}: published last, on the write's transaction, with who made it`, async () => {
			const h = harness({ typed: [write] });
			await withRequester({ userId: 'u1' }, () => WRITES[name]!.run(h.service));
			expect(h.calls.at(-1)).toEqual({ call: `typed ${write}`, tx: OPENED });
			expect(h.calls.at(-2)!.call).toBe('publishMany');
			expect(h.typed).toEqual([{ write, options: { tx: OPENED, metadata: { userId: 'u1' } }, actorId: 'u1' }]);
		});

		it(`${name}: opens the transaction by itself, with lifecycle events off or no bus for them`, async () => {
			for (const off of [{ lifecycle: false }, { bus: false }]) {
				const h = harness({ typed: [write], ...off });
				await WRITES[name]!.run(h.service);
				expect(h.transactions()).toEqual(['open', 'commit']);
				// No diff to make, so no read before the write.
				expect(h.calls.map((c) => c.call)).toEqual([name, `typed ${write}`]);
				expect(h.typed[0]).toMatchObject({ options: { metadata: undefined }, actorId: null });
			}
		});
	}

	// The event's `updated_by` and `created_by` are a person's id or nothing: the app's own actor has an id and is nobody.
	it.each([
		["the app's own work: a job, a handler, a sync", systemActor('t1')],
		["a sync's 'system'", { userId: 'system' }],
		['a blank id, as a missing header leaves', { userId: '', tenantId: 't1', roles: ['exporter'] }],
	] as Array<[string, RequesterContext]>)('%s: written by no person', async (_who, requester) => {
		for (const [name, write] of [['create', 'created'], ['update', 'updated'], ['delete', 'deleted']] as const) {
			const h = harness({ typed: [write] });
			await withRequester(requester, () => WRITES[name]!.run(h.service));
			expect(h.typed.map((t) => t.actorId)).toEqual([null]);
		}
	});

	it("another write's event opens nothing", async () => {
		const h = harness({ bus: false, typed: ['deleted'] });
		await h.service['createRow']({ name: 'Ada' });
		expect(h.transactions()).toEqual([]);
		expect(h.typed).toEqual([]);
	});
});

describe("a row that isn't there", () => {
	for (const [title, over] of [['with a bus', {}], ['with none', { bus: false }], ['with a typed event', { typed: ['updated', 'deleted'] as const }]] as const) {
		it(`update and delete throw \`Contact <id> not found\` and record nothing, ${title}`, async () => {
			for (const run of [(s: Service) => s['updateRow']('ghost', { name: 'x' }), (s: Service) => s['deleteRow']('ghost')]) {
				const h = harness({ row: null, ...over });
				const err = await run(h.service).catch((e: unknown) => e);
				expect(err).toBeInstanceOf(NotFoundError);
				expect((err as Error).message).toBe('Contact ghost not found');
				expect(h.events).toEqual([]);
				expect(h.typed).toEqual([]);
				expect(h.transactions().at(-1)).not.toBe('commit');
			}
		});
	}
});

describe('an update that names no field (HTTP-1)', () => {
	const EMPTY: Record<string, Partial<Contact>> = { 'no key at all': {}, 'keys with no value': { name: undefined } };
	for (const [name, input] of Object.entries(EMPTY)) {
		for (const over of [{ bus: false }, {}, { typed: ['updated'] as const }]) {
			it(`${name}: the row as it is, read and never written, nothing recorded (${JSON.stringify(over)})`, async () => {
				const h = harness(over);
				expect(await h.service['updateRow']('c1', input)).toEqual(ADA);
				expect(h.calls.map((c) => c.call)).toEqual(['findForWrite']);
				expect([h.events, h.typed]).toEqual([[], []]);
			});
		}
	}

	it("a row that isn't there is not found, as for any other update", async () => {
		const h = harness({ row: null, bus: false });
		await expect(h.service['updateRow']('c1', {})).rejects.toThrow(new NotFoundError('Contact c1 not found'));
	});

	it('with something of the row saved beside it (its custom fields), it is an update, with its events', async () => {
		const h = harness({ typed: ['updated'] });
		await h.service['updateRow']('c1', {}, undefined, { savedBeside: true });
		expect(h.calls.map((c) => c.call)).toEqual(['findForWrite', 'update', 'publishMany', 'typed updated']);
		expect(h.events.map((e) => e.type)).toEqual(['contact.updated']);
	});

	it('`null` is a value: it clears the field', async () => {
		const h = harness({ bus: false });
		await h.service['updateRow']('c1', { name: null as never });
		expect(h.calls.map((c) => c.call)).toEqual(['update']);
	});
});

describe('what an event holds', () => {
	it("an update's: the row after it, and each field that changed; a delete's: nothing but the id", async () => {
		const h = harness();
		await h.service['updateRow']('c1', { name: 'Ada L.' });
		await h.service['deleteRow']('c1');
		expect(h.events.map((e) => [e.type, e.aggregateId, e.payload])).toEqual([
			['contact.updated', 'c1', { snapshot: { name: 'Ada L.' } }],
			['contact.field_changed', 'c1', { fieldName: 'name', oldValue: 'Ada', newValue: 'Ada L.' }],
			['contact.deleted', 'c1', {}],
		]);
	});
});
