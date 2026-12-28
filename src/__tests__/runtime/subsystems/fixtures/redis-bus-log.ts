/**
 * One RedisEventBus over the real `ioredis`, for `event-bus.redis-log.spec.ts`, which reads all this process prints.
 * `ADDRESS` is the address as an app sets it, `PORT` in it replaced by the port of the small Redis below. `REFUSES`: the
 * command that Redis refuses, in its own words. `CALLS`: the method of the bus that is called with an event, and not caught.
 */
import 'reflect-metadata';
import { createServer, type AddressInfo, type Socket } from 'node:net';

import { testAccess } from '../../../../../runtime/access/testing';
import { buildLifecycleEvent } from '../../../../../runtime/base-classes/lifecycle-events';
import { RedisEventBus } from '../../../../../runtime/subsystems/events/event-bus.redis-backend';

const refuses = process.env.REFUSES;
const bulk = (text: string) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
const sockets = new Set<Socket>();

const REFUSALS: Record<string, string> = { auth: '-WRONGPASS invalid username-password pair or user is disabled.\r\n' };
const refusal = (command: string) => REFUSALS[command] ?? `-NOPERM User bob-the-user has no permissions to run the '${command}' command\r\n`;

const ANSWERS: Record<string, (args: string[]) => string> = {
	info: () => bulk('redis_version:7.2.0\r\nloading:0'),
	subscribe: ([channel]) =>
		`*3\r\n${bulk('subscribe')}${bulk(channel!)}:1\r\n*3\r\n${bulk('message')}${bulk(channel!)}${bulk('{"payload":ada@example.com}')}`,
};

const server = createServer((socket) => {
	sockets.add(socket);
	socket.on('error', () => {});
	socket.on('data', (data) => {
		const lines = data.toString().split('\r\n');
		while (lines.length > 1) {
			const words = lines.splice(0, 1 + 2 * Number(lines[0]!.slice(1))).filter((_, i) => i > 0 && i % 2 === 0);
			const command = words[0]!.toLowerCase();
			socket.write(command === refuses ? refusal(command) : (ANSWERS[command] ?? (() => '+OK\r\n'))(words.slice(1)));
		}
	});
});

server.listen(0, '127.0.0.1', async () => {
	const address = process.env.ADDRESS!.replace('PORT', String((server.address() as AddressInfo).port));
	const bus = new RedisEventBus(address, testAccess(), { backend: 'redis' });
	// Not caught: a start that fails ends the process, and what the runtime prints of the error is part of the output.
	await bus.onModuleInit();
	bus.subscribe('contact.created', async () => {});
	const event = { ...buildLifecycleEvent('contact', 'created', 'c1'), payload: { email: 'ada@example.com' } };
	if (process.env.CALLS === 'publish') await bus.publish(event);
	if (process.env.CALLS === 'publishMany') await bus.publishMany([event]);
	setTimeout(() => {
		server.close();
		for (const socket of sockets) socket.destroy();
	}, 300);
	setTimeout(() => process.exit(0), 900);
});
