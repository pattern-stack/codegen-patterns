/**
 * Whose event it is (LAYER-3, `runtime/subsystems/events/event-tenant.ts`), as each bus stores it: the tenant the event
 * names, else the requester's. A table of who publishes × what they name, for a typed event and a lifecycle one, with
 * `events.multi_tenant` on and off.
 */
import { describe, expect, it } from 'bun:test';
import { SYSTEM_TENANT } from '@pattern-stack/jobs';

import { buildLifecycleEvent } from '../../../../runtime/base-classes/lifecycle-events';
import { testAccess } from '../../../../runtime/access/testing';
import { NO_TENANT, withAllTenants, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { DrizzleEventBus } from '../../../../runtime/subsystems/events/event-bus.drizzle-backend';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';
import { RedisEventBus } from '../../../../runtime/subsystems/events/event-bus.redis-backend';
import { MissingTenantIdError } from '../../../../runtime/subsystems/events/events-errors';
import { TypedEventBus } from '../../../../runtime/subsystems/events/generated/bus';

const PAYLOAD = { accountId: null, contactId: 'c1', createdBy: 'u1' };

/** The three buses, and what each stored or sent: the event's metadata, and the outbox row's `tenant_id`. */
const BUSES = {
	drizzle: (multiTenant: boolean) => {
		const rows: { tenantId?: string | null; metadata?: Record<string, unknown> }[] = [];
		const db = { insert: () => ({ values: async (v: never) => void rows.push(...[v].flat()) }) };
		return { bus: new DrizzleEventBus(db as never, testAccess(), { backend: 'drizzle', multiTenant }), stored: () => rows.map((r) => [r.metadata?.tenantId, r.tenantId]) };
	},
	memory: (multiTenant: boolean) => {
		const bus = new MemoryEventBus(testAccess(), { backend: 'memory', multiTenant });
		return { bus, stored: () => bus.publishedEvents.map((e) => [e.metadata?.tenantId, e.metadata?.tenantId]) };
	},
	redis: (multiTenant: boolean) => {
		const sent: { metadata?: Record<string, unknown> }[] = [];
		const publish = (_channel: string, message: string) => void sent.push(JSON.parse(message));
		const bus = new RedisEventBus('redis://unused', testAccess(), { backend: 'redis', multiTenant });
		Object.assign(bus, { connected: true, publisher: { publish, pipeline: () => ({ publish, exec: async () => [] }) } });
		return { bus, stored: () => sent.map((e) => [e.metadata?.tenantId, e.metadata?.tenantId]) };
	},
};

const as = <T>(requester: RequesterContext | null, fn: () => Promise<T>) => (requester ? withRequester(requester, fn) : fn());

const PUBLISHERS: { who: string; requester: RequesterContext | null; names?: string | null; tenant: string | null | undefined }[] = [
	{ who: 'a requester with a tenant, naming none', requester: { userId: 'u1', tenantId: 't1' }, tenant: 't1' },
	{ who: 'a requester with a tenant, naming another', requester: { userId: 'u1', tenantId: 't1' }, names: 't2', tenant: 't2' },
	{ who: 'a requester with a tenant, naming the null one', requester: { userId: 'u1', tenantId: 't1' }, names: null, tenant: null },
	{ who: 'a job with no tenant (the null-tenant partition)', requester: { userId: '__system__', tenantId: null }, tenant: null },
	// A step hands its own run's `tenantId` on, which can be a word for having none (ACCESS-2b-1). It has said so: none is
	// not the requester's.
	{ who: "a step handing on its run's word for the null one", requester: { userId: 'u1', tenantId: 't1' }, names: SYSTEM_TENANT, tenant: null },
	{ who: "a step handing on its run's word for none", requester: { userId: 'u1', tenantId: 't1' }, names: NO_TENANT, tenant: undefined },
	{ who: 'a requester with no tenant at all', requester: { userId: 'u1' }, tenant: undefined },
	{ who: 'nobody', requester: null, tenant: undefined },
];

for (const [name, make] of Object.entries(BUSES)) {
	describe(`${name}, events.multi_tenant: true`, () => {
		for (const { who, requester, names, tenant } of PUBLISHERS) {
			const metadata = names === undefined ? {} : { tenantId: names };

			it(`a typed event by ${who}: ${tenant === undefined ? 'refused' : `tenant ${tenant}`}`, async () => {
				const { bus, stored } = make(true);
				const publish = () => new TypedEventBus(bus, true).publish('contact_created', 'c1', PAYLOAD, { metadata });
				if (tenant === undefined) {
					await expect(as(requester, publish)).rejects.toBeInstanceOf(MissingTenantIdError);
					expect(stored()).toEqual([]);
				} else {
					await as(requester, publish);
					expect(stored()).toEqual([[tenant, tenant]]);
				}
			});

			it(`a lifecycle event by ${who}: stored, tenant ${tenant ?? 'NULL'}`, async () => {
				const { bus, stored } = make(true);
				const event = buildLifecycleEvent('contact', 'created', 'c1', {});
				await as(requester, () => bus.publishMany([{ ...event, metadata: { ...event.metadata, ...metadata } }]));
				const [[inMetadata, inColumn]] = stored() as [[unknown, unknown]];
				expect(inMetadata).toBe(tenant);
				expect(inColumn ?? null).toBe(tenant ?? null);
			});
		}
	});

	it(`${name}, the option off: nothing is stamped and nothing refused, whoever publishes`, async () => {
		for (const { requester } of PUBLISHERS) {
			const { bus, stored } = make(false);
			await as(requester, async () => {
				await new TypedEventBus(bus, false).publish('contact_created', 'c1', PAYLOAD);
				await bus.publishMany([buildLifecycleEvent('contact', 'created', 'c1', {})]);
			});
			expect(stored()).toEqual([[undefined, undefined], [undefined, undefined]]);
		}
	});
}

// An app's own publish: a bus has no row to ask. A service's, in the row's tenant: `base-service-writes.spec.ts`.
it('inside withAllTenants, an event published by hand is the requester’s own tenant’s unless it names one', async () => {
	const { bus, stored } = BUSES.memory(true);
	await withRequester({ userId: 'u1', tenantId: 't1' }, () =>
		withAllTenants(() => new TypedEventBus(bus, true).publish('contact_created', 'c1', PAYLOAD)),
	);
	expect(stored()).toEqual([['t1', 't1']]);
});
