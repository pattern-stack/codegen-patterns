/**
 * What an app with the Redis event bus prints, all of it, over the real `ioredis`: never the address's user or password, and
 * never what a message says. Each run is its own process, on Bun and on Node, whose URL error keeps the whole address.
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

const FIXTURE = join(import.meta.dir, 'fixtures/redis-bus-log.ts');
const REPO = join(import.meta.dir, '../../../..');

/** The fixture as Node runs it, handed over on its standard input. */
let built = '';
beforeAll(() => {
	const build = spawnSync('bun', ['build', FIXTURE, '--target', 'node', '--packages', 'external'], { encoding: 'utf8' });
	if (build.status !== 0) throw new Error(build.stderr);
	built = build.stdout;
});

const RUNTIMES: Record<string, { args: string[]; input: () => string }> = {
	bun: { args: [FIXTURE], input: () => '' },
	node: { args: ['--input-type=module', '-'], input: () => built },
};

type Env = { ADDRESS: string; REFUSES?: string; CALLS?: string };

function run(runtime: string, env: Env): Promise<{ status: number | null; output: string }> {
	return new Promise((done) => {
		const { args, input } = RUNTIMES[runtime]!;
		const child = spawn(runtime, args, { cwd: REPO, env: { ...process.env, NO_COLOR: '1', ...env } });
		let output = `on ${runtime}:\n`;
		child.stdout.on('data', (d) => (output += d));
		child.stderr.on('data', (d) => (output += d));
		child.on('close', (status) => done({ status, output }));
		child.stdin.end(input());
	});
}

/** The same on each runtime, side by side: most of a run is waiting. */
const onEach = (env: Env) => Promise.all(Object.keys(RUNTIMES).map((runtime) => run(runtime, env)));

const SECRETS = /bob-the-user|s3cr3t|ada@|"?payload"?:/;
const GOOD = 'redis://bob-the-user:s3cr3t%2Fword@127.0.0.1:PORT/2';

describe('the log of the Redis event bus', () => {
	it('says where Redis is at the start, drops a broken message unquoted, and says that the connection was lost', async () => {
		for (const { status, output } of await onEach({ ADDRESS: GOOD })) {
			expect(output).toMatch(/RedisEventBus uses Redis at 127\.0\.0\.1:\d+, database 2/);
			expect(output).toContain('Dropped a message on channel "events:contact.created": it is not an event as JSON');
			expect(output).toMatch(/Redis publisher error: .*ECONNREFUSED/);
			expect(output).toMatch(/Redis subscriber error: .*ECONNREFUSED/);
			expect(output).not.toMatch(SECRETS);
			expect(status).toBe(0);
		}
	});

	it.each([
		['a subscription', { REFUSES: 'subscribe' }, /Failed to subscribe to channel "events:contact\.created": .*NOPERM User \*\*\* has/],
		["the client's own question at the start", { REFUSES: 'info' }, /NOPERM User \*\*\* has no permissions to run the 'info' command/],
		['the password', { REFUSES: 'auth' }, /Redis publisher error: .*WRONGPASS/],
		['the password, and an event is sent', { REFUSES: 'auth', CALLS: 'publish' }, /WRONGPASS/],
		['the password, and events are sent', { REFUSES: 'auth', CALLS: 'publishMany' }, /WRONGPASS/],
		['an event', { REFUSES: 'publish', CALLS: 'publish' }, /NOPERM User \*\*\* has/],
		['events', { REFUSES: 'publish', CALLS: 'publishMany' }, /NOPERM User \*\*\* has/],
	])('says no more than why when Redis refuses %s', async (_, env, why) => {
		for (const { status, output } of await onEach({ ADDRESS: GOOD, ...env })) {
			expect(output).toMatch(why);
			expect(output).not.toMatch(SECRETS);
			// An error nobody caught ended the process, and all of it was printed.
			expect(status === 0).toBe(!('CALLS' in env));
		}
	});

	it.each([
		['a port that is none', 'redis://bob-the-user:s3cr3t@127.0.0.1:99999999'],
		['a / in the password', 'redis://bob-the-user:pa/s3cr3t@127.0.0.1:6379'],
		['a / after digits, so the user reads as the host', 'redis://bob-the-user:12/s3cr3t@127.0.0.1:6379'],
		['a # after digits', 'redis://bob-the-user:12#s3cr3t@127.0.0.1:6379'],
		['a % that encodes nothing', 'redis://bob-the-user:s3cr3t%zz@127.0.0.1:6379'],
		['another scheme', 'https://bob-the-user:s3cr3t@127.0.0.1:6379'],
		['the @ before the host encoded too', 'redis://bob-the-user%3As3cr3t%40127.0.0.1:6379'],
	])('stops the start at an address with %s, and says how to write one', async (_, ADDRESS) => {
		for (const { status, output } of await onEach({ ADDRESS })) {
			expect(output).toContain("RedisEventBus can't read the address of Redis");
			expect(output).toContain('%40 for @');
			expect(output).not.toMatch(SECRETS);
			expect(status).not.toBe(0);
		}
	});
});
