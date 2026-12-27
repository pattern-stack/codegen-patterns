/**
 * RedisEventBus over a fake client: what a failed publish does. A pipeline resolves with each command's error in its
 * result, so a bus that doesn't read it reports a lost event as sent, and the write beside it as recorded (LAYER-3).
 */
import { describe, expect, it } from 'bun:test';

import { testAccess } from '../../../../runtime/access/testing';
import { buildLifecycleEvent } from '../../../../runtime/base-classes/lifecycle-events';
import { RedisEventBus } from '../../../../runtime/subsystems/events/event-bus.redis-backend';

function busWith(results: [Error | null, unknown][]) {
	const sent: string[] = [];
	const bus = new RedisEventBus('redis://unused', testAccess(), { backend: 'redis' });
	const pipeline = { publish: (channel: string) => void sent.push(channel), exec: async () => results };
	Object.assign(bus, { connected: true, publisher: { pipeline: () => pipeline } });
	return { bus, sent };
}

const events = [buildLifecycleEvent('contact', 'created', 'c1'), buildLifecycleEvent('party', 'created', 'c1')];

describe('RedisEventBus.publishMany', () => {
	it('sends every event', async () => {
		const { bus, sent } = busWith([[null, 1], [null, 1]]);
		await bus.publishMany(events);
		expect(sent).toEqual(['events:contact.created', 'events:party.created']);
	});

	it('throws the first command that failed', async () => {
		const { bus } = busWith([[null, 1], [new Error('READONLY replica'), undefined]]);
		await expect(bus.publishMany(events)).rejects.toThrow('READONLY replica');
	});
});
