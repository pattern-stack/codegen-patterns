/**
 * Who an event's handlers run as (ACCESS-2b-1), on each of the three buses: the app's own actor, in the tenant the event
 * names, with what the role `system` grants, whoever published it. The Redis bus runs over a stand-in for `ioredis`,
 * through `EventsModule`, which loads the class by path: nothing else would notice an argument it was not given.
 */
import 'reflect-metadata';
import { describe, expect, it, mock } from 'bun:test';
import { Test } from '@nestjs/testing';

import { Access } from '../../../../runtime/access/index';
import { testAccess } from '../../../../runtime/access/testing';
import { getTenantId, requireRequester, systemActor, tryGetRequester, withRequester, type RequesterContext } from '../../../../runtime/base-classes/tenant-context';
import { AccessModule } from '../../../../runtime/nest-access.module';
import { DrizzleEventBus } from '../../../../runtime/subsystems/events/event-bus.drizzle-backend';
import { MemoryEventBus } from '../../../../runtime/subsystems/events/event-bus.memory-backend';
import type { DomainEvent, IEventBus } from '../../../../runtime/subsystems/events/event-bus.protocol';
import { EventsModule } from '../../../../runtime/subsystems/events/events.module';
import { EVENT_BUS } from '../../../../runtime/subsystems/events/events.tokens';
import { outboxSelect } from './_outbox-reads';

const GRANTS = { system: { 'invoice.send': ['tenant'] } };
const access = testAccess({ tenants: true, grants: GRANTS });

/** Somebody in another tenant, who holds nothing the handler asks for: whoever published, or drained. */
const ADA: RequesterContext = { userId: 'ada', tenantId: 'north', roles: ['member'], grants: new Map() };

const event = (metadata?: Record<string, unknown>): DomainEvent => ({
	id: 'evt-1',
	type: 'invoice_sent',
	aggregateId: 'inv-1',
	aggregateType: 'invoice',
	payload: {},
	occurredAt: new Date('2026-01-01T00:00:00Z'),
	metadata: { pool: 'events_change', direction: 'change', ...metadata },
});

/** The three-channel stand-in for Redis: what is published on one client reaches the listeners of the other. */
const listeners = new Set<(channel: string, message: string) => void>();
class FakeRedis {
	readonly options = { host: 'unused', port: 6379, db: 0 };
	on(what: string, listener: (channel: string, message: string) => void) {
		if (what === 'message') listeners.add(listener);
		return this;
	}
	async publish(channel: string, message: string) {
		// As a socket delivers: outside the publisher's call.
		await new Promise<void>((done) => setTimeout(() => (listeners.forEach((l) => l(channel, message)), done()), 0));
	}
	sendCommand() {}
	async subscribe() {}
	async unsubscribe() {}
	disconnect() {
		listeners.clear();
	}
}
mock.module('ioredis', () => ({ default: FakeRedis }));

type Delivery = { actor: RequesterContext | undefined; trigger?: RequesterContext | undefined };

/** Publish one event as Ada, and say who its handler (and the bridge, where a bus has one) ran as. */
const BUSES: Record<string, (event: DomainEvent, handler?: () => unknown) => Promise<Delivery>> = {
	memory: async (e, handler) => {
		const bus = new MemoryEventBus(access);
		return deliver(bus, () => withRequester(ADA, () => bus.publish(e)), handler);
	},
	drizzle: async (e, handler) => {
		const seen: { trigger?: RequesterContext | undefined } = {};
		const select = outboxSelect(({ tier }) => (tier === 'domain' ? [e] : []));
		const update = { set: () => ({ where: () => ({ returning: async () => [{ id: e.id }] }) }) };
		const tx = { select, update: () => update };
		const db = { ...tx, transaction: async (fn: (t: unknown) => unknown) => fn(tx) };
		const bridge = { processEvent: async () => void (seen.trigger = tryGetRequester()) };
		const bus = new DrizzleEventBus(db as never, access, { backend: 'drizzle' }, bridge as never);
		return { ...(await deliver(bus, () => withRequester(ADA, () => bus.drainOnce()), handler)), trigger: seen.trigger };
	},
	redis: async (e, handler) => {
		const app = await Test.createTestingModule({
			imports: [
				AccessModule.forRoot({ source: 'config', grants: GRANTS, defaultRole: null, tenants: true, routed: [] }),
				EventsModule.forRoot({ backend: 'redis', redisUrl: 'redis://stand-in' }),
			],
		}).compile();
		await app.init();
		try {
			const bus = app.get<IEventBus>(EVENT_BUS);
			return await deliver(bus, () => withRequester(ADA, () => bus.publish(e)), handler);
		} finally {
			await app.close();
		}
	},
};

async function deliver(bus: IEventBus, publish: () => Promise<unknown>, handler?: () => unknown): Promise<Delivery> {
	let actor: RequesterContext | undefined;
	const handled = new Promise<void>((done) => {
		bus.subscribe('invoice_sent', async () => {
			actor = tryGetRequester();
			await handler?.();
			done();
		});
	});
	await publish();
	await Promise.race([handled, new Promise((r) => setTimeout(r, 200))]);
	return { actor };
}

const asSystem = (tenantId: string | null | undefined) => ({ ...systemActor(tenantId), grants: new Map([['invoice.send', new Set(['tenant'])]]) });

describe.each(Object.keys(BUSES))('the %s bus', (name) => {
	const run = BUSES[name]!;

	it("runs a handler as `system` in the event's tenant, published by somebody in another", async () => {
		const { actor, trigger } = await run(event({ tenantId: 'south' }), () => new Access<string>().require('invoice.send'));
		expect(actor).toEqual(asSystem('south'));
		if (name === 'drizzle') expect(trigger).toEqual(asSystem('south'));
	});

	it('gives it the null partition when the event names null, and no tenant when it names none', async () => {
		expect((await run(event({ tenantId: null }))).actor).toEqual(asSystem(null));

		let read: unknown;
		const { actor, trigger } = await run(event(), () => {
			try {
				read = getTenantId('strict', 'InvoiceRepository');
			} catch (err: unknown) {
				read = (err as Error).name;
			}
		});
		expect(actor).toEqual(asSystem(undefined));
		expect('tenantId' in actor!).toBe(false);
		expect(read).toBe('MissingTenantIdError');
		if (name === 'drizzle') expect('tenantId' in trigger!).toBe(false);
	});
});

describe('the memory bus', () => {
	it("still fails the publisher's call with the handler's error, and leaves the publisher as they were", async () => {
		const bus = new MemoryEventBus(access);
		bus.subscribe('invoice_sent', async () => new Access<string>().require('invoice.delete'));
		await withRequester(ADA, async () => {
			// Awaited by hand: `expect(…).rejects` turns Bun's event loop itself, and the context doesn't survive that.
			const failure = await bus.publish(event({ tenantId: 'south' })).then(() => null, (err: Error) => err);
			expect(requireRequester()).toBe(ADA);
			expect(failure?.message).toContain('this needs the permission invoice.delete');
		});
	});
});
