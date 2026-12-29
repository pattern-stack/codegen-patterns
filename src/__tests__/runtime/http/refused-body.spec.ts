/** What becomes of a connection whose request was refused before its body was read (`runtime/http/unread-body.ts`), on Node and on Bun. */
import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { leavesBodyUnread } from '../../../../runtime/http/unread-body';

const fixture = join(import.meta.dir, 'fixtures/serve-refused-body.ts');
// Inside the repository, where Node finds the packages.
const builtForNode = resolve(import.meta.dir, `../../../../test/tmp/refused-body-on-node-${process.pid}.mjs`);
afterAll(() => rmSync(builtForNode, { force: true }));

function run(program: string, file: string): string[] {
	const { status, stdout, stderr, error } = spawnSync(program, [file], { encoding: 'utf8', timeout: 60_000 });
	if (error) throw error;
	if (status !== 0) throw new Error(stderr);
	return stdout.trim().split('\n');
}

describe('a refusal that leaves a body unread', () => {
	it("on Node closes its connection, so nobody's next request waits behind it; every other request keeps it", () => {
		const build = spawnSync(process.execPath, ['build', fixture, '--target', 'node', '--packages', 'external', '--outfile', builtForNode], { encoding: 'utf8' });
		if (build.status !== 0) throw new Error(build.stderr);
		const feeds = (target: string) =>
			[
				'a feed, too large: 413, and closed',
				'a feed, not JSON: 415, and closed',
				'no such feed: 404, and closed',
				'a feed, no right to it: 403, and closed',
				"another site's page: 403, and closed",
				'a feed, read whole: 502, and the next request is answered',
				'a feed, no body: 404, and the next request is answered',
			].map((line) => `${target}, ${line}`);
		expect(run('node', builtForNode)).toEqual([
			...feeds('nest'),
			// Node reads the rest of it away, as nobody has taken the body from it.
			'nest, a route, too large: 413, and the next request is answered',
			"nest, a route that passes on another server's answer: 404, and the next request is answered",
			'nest, a route, nobody signed in: 404, and the next request is answered',
			'nest, a route, read whole: 404, and the next request is answered',
			...feeds('hono'),
			'hono, a route, too large: 413, and closed',
			"hono, a route that passes on another server's answer: 200, and closed",
			'hono, a route, nobody signed in: 401, and closed',
			'hono, a route, read whole: 201, and the next request is answered',
		]);
	}, 90_000);

	it('on Bun a request without a body, or with one that was read, keeps its connection', () => {
		const kept = run(process.execPath, fixture).filter((line) => /read whole|no body/.test(line));
		expect(kept.map((line) => line.replace(/^.*, and/, 'and'))).toEqual(Array(6).fill('and the next request is answered'));
	}, 90_000);

	it('is told by the request: HTTP/1, a body, and not all of it here', () => {
		const request = { complete: false, headers: { 'content-length': '9' }, httpVersionMajor: 1 };
		expect(leavesBodyUnread(request)).toBe(true);
		expect(leavesBodyUnread({ ...request, headers: { 'transfer-encoding': 'chunked' } })).toBe(true);
		for (const other of [{ complete: true }, { headers: {} }, { headers: { 'content-length': '0' } }, { httpVersionMajor: 2 }]) expect(leavesBodyUnread({ ...request, ...other })).toBe(false);
	});
});
