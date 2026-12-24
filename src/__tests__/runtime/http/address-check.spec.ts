/**
 * The address check on Node itself and on Bun's `node:http`, over HTTP/1 and HTTP/2: what a server makes of a `Host` before the app sees
 * it isn't the same on both, and an app may run on either. Everything `createApp` serves, on Bun: `targets/http.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { connect as connectHttp2 } from 'node:http2';
import { connect } from 'node:net';
import { dirname, resolve } from 'node:path';
import { Hono } from 'hono';

import { useAddressCheck } from '../../../../runtime/http/hono';

// Inside the repository, where Node finds the packages.
const built = resolve(import.meta.dir, `../../../../test/tmp/serve-checked-${process.pid}.mjs`);
beforeAll(() => {
	mkdirSync(dirname(built), { recursive: true });
	const build = spawnSync('bun', ['build', `${import.meta.dir}/fixtures/serve-checked.ts`, '--target', 'node', '--packages', 'external', '--outfile', built], { encoding: 'utf8' });
	if (build.status !== 0) throw new Error(build.stderr);
}, 30_000);
afterAll(() => rmSync(built, { force: true }));

describe.each(['node', 'bun'] as const)('under %s', (runtime) => {
	let app: ChildProcess;
	let port = 0;
	let http2Port = 0;
	beforeAll(async () => {
		app = spawn(runtime, [built], { stdio: ['ignore', 'pipe', 'inherit'] });
		[port, http2Port] = await new Promise<[number, number]>((ready, failed) => {
			app.stdout!.once('data', (line) => {
				const [, one, two] = /ports (\d+) (\d+)/.exec(String(line))!;
				ready([Number(one), Number(two)]);
			});
			app.once('error', failed);
			app.once('exit', (code) => failed(new Error(`the app exited (${code})`)));
		});
	}, 30_000);
	afterAll(() => void app?.kill());

	/** What a request with these header lines is answered: `answered`, the refusal's code, or the status of a server that refuses it itself. */
	const ask = (lines: readonly string[], version = '1.1', target = '/') =>
		new Promise<string>((done, failed) => {
			let text = '';
			const socket = connect(port, '127.0.0.1');
			socket.on('data', (chunk) => (text += String(chunk)));
			socket.on('error', failed);
			socket.on('close', () => done(/answered|foreign_\w+/.exec(text)?.[0] ?? /^HTTP\/1\.\d (\d+)/.exec(text)?.[1] ?? 'nothing'));
			socket.write(`POST ${target} HTTP/${version}\r\n${[...lines, 'content-length: 0', 'connection: close'].join('\r\n')}\r\n\r\n`);
		});

	it('answers its own names, and an address in digits', async () => {
		for (const host of ['localhost', 'LOCALHOST:80', 'localhost.', '127.0.0.1:3000', '[::1]:3000', '10.0.3.7']) expect([host, await ask([`host: ${host}`])]).toEqual([host, 'answered']);
	});

	it('answers no other, nor two, nor none', async () => {
		for (const host of ['some-site.example', 'localhost.some-site.example', 'localhost..']) expect([host, await ask([`host: ${host}`])]).toEqual([host, 'foreign_host']);
		// Node hands on the first of two and forgets the other: the app sees both.
		for (const lines of [['host: localhost', 'host: some-site.example'], ['host: some-site.example', 'host: localhost'], ['host: localhost', 'Host: localhost']]) expect([lines, await ask(lines)]).toEqual([lines, 'foreign_host']);
		expect(await ask([])).toBe('400');
		// HTTP/1.0 may leave it out. The server then takes the address it listens on for it, and the app doesn't.
		expect(await ask([], '1.0')).toBe('foreign_host');
	});

	it("refuses another site's page, one that points a name of its own here too", async () => {
		expect(await ask(['host: localhost', 'origin: https://some-site.example'])).toBe('foreign_page');
		expect(await ask(['host: localhost', 'origin: http://localhost', 'origin: https://some-site.example'])).toBe('foreign_page');
		expect(await ask(['host: localhost', 'sec-fetch-site: cross-site'])).toBe('foreign_page');
		expect(await ask(['host: some-site.example', 'origin: http://some-site.example', 'sec-fetch-site: same-origin'])).toBe('foreign_host');
		expect(await ask(['host: localhost', 'origin: http://localhost'])).toBe('answered');
	});

	it('goes by Host alone over HTTP/1, whatever the request line says', async () => {
		for (const target of ['http://localhost/', 'http://127.0.0.1/', 'http://app.example.com/']) {
			expect([target, await ask(['host: some-site.example'], '1.1', target)]).toEqual([target, 'foreign_host']);
			expect([target, await ask(['host:'], '1.1', target)]).toEqual([target, 'foreign_host']);
			expect([target, await ask([], '1.0', target)]).toEqual([target, 'foreign_host']);
			expect([target, await ask([], '1.1', target)]).toEqual([target, '400']);
		}
	});

	/** The same over HTTP/2. */
	const askHttp2 = (headers: Readonly<Record<string, string>>) =>
		new Promise<string>((done, failed) => {
			const client = connectHttp2(`http://127.0.0.1:${http2Port}`);
			client.on('error', failed);
			const request = client.request({ ':method': 'POST', ':path': '/', ...headers });
			let text = '';
			request.on('data', (chunk) => (text += String(chunk)));
			request.on('error', failed);
			request.on('close', () => {
				client.close();
				done(/answered|foreign_\w+/.exec(text)?.[0] ?? text);
			});
			request.end();
		});

	it('over HTTP/2, goes by the name the request was sent to (:authority), and by Host where there is one', async () => {
		for (const authority of ['localhost', `localhost:${http2Port}`, '127.0.0.1', 'app.example.com', 'APP.example.com:8443']) expect([authority, await askHttp2({ ':authority': authority })]).toEqual([authority, 'answered']);
		for (const authority of ['some-site.example', 'localhost.some-site.example']) expect([authority, await askHttp2({ ':authority': authority })]).toEqual([authority, 'foreign_host']);
		expect(await askHttp2({ ':authority': 'localhost', host: 'some-site.example' })).toBe('foreign_host');
		// The page's half compares with the same name.
		expect(await askHttp2({ ':authority': 'app.example.com', origin: 'https://app.example.com' })).toBe('answered');
		expect(await askHttp2({ ':authority': 'app.example.com', origin: 'https://some-site.example' })).toBe('foreign_page');
		expect(await askHttp2({ ':authority': 'some-site.example', origin: 'https://some-site.example', 'sec-fetch-site': 'same-origin' })).toBe('foreign_host');
	});
});

it('takes :authority from an HTTP/2 request alone', async () => {
	const app = new Hono();
	useAddressCheck(app, { settings: { origins: undefined, hosts: undefined }, listenOn: '127.0.0.1' });
	app.get('/', (c) => c.text('answered'));
	const status = async (env?: object) => (await app.request('/', {}, env)).status;
	const incoming = (httpVersionMajor: number) => ({ incoming: { httpVersionMajor, headers: { ':authority': 'localhost' } } });
	// The request's own URL says `localhost` each time, and is no evidence.
	expect([await status(incoming(2)), await status(incoming(1)), await status()]).toEqual([200, 403, 403]);
});
