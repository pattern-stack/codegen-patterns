/**
 * `DRIZZLE_VERSION` is the one place that says which Drizzle codegen is built against (DRZ-3). A `package.json` and a
 * guide can't import it, so this holds them to it.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { DRIZZLE_KIT, DRIZZLE_NEXT, DRIZZLE_ORM, DRIZZLE_PEER_RANGE, DRIZZLE_VERSION } from '../../config/drizzle-version';

const REPO = path.resolve(import.meta.dir, '../../..');
const read = (file: string) => fs.readFileSync(path.join(REPO, file), 'utf-8');
type Pkg = { devDependencies: Record<string, string>; peerDependencies: Record<string, string> };
const pkg = (file: string) => JSON.parse(read(file)) as Pkg;

describe('the Drizzle version', () => {
	it('is the one the repo installs, orm and kit', () => {
		const { devDependencies } = pkg('package.json');
		expect([devDependencies['drizzle-orm'], devDependencies['drizzle-kit']]).toEqual([DRIZZLE_VERSION, DRIZZLE_VERSION]);
	});

	it('is the only release an app may bring: the peer range of both packages takes it and not the next one', () => {
		for (const file of ['package.json', 'packages/jobs/package.json']) {
			expect([file, pkg(file).peerDependencies['drizzle-orm']]).toEqual([file, DRIZZLE_PEER_RANGE]);
		}
		const taken = ['1.0.0-rc.4', DRIZZLE_VERSION, DRIZZLE_NEXT, '1.0.0'].filter((v) => Bun.semver.satisfies(v, DRIZZLE_PEER_RANGE));
		expect(taken).toEqual([DRIZZLE_VERSION]);
	});

	it('has the next one beside it, to be tested on', () => {
		expect(pkg('package.json').devDependencies['drizzle-orm-next']).toBe(`npm:drizzle-orm@${DRIZZLE_NEXT}`);
	});

	it('is the only release the guides tell an app to write, and never under a caret', () => {
		for (const file of ['docs/CONSUMER-SETUP.md', 'docs/consumer/drizzle.md']) {
			const text = read(file);
			const named = [...text.matchAll(/drizzle-(?:orm|kit)@[\w.^-]*\w/g)].map(([found]) => found);
			expect([file, [...new Set(named)].sort()]).toEqual([file, [DRIZZLE_KIT, DRIZZLE_ORM]]);
			// The one place a guide may name a caret is the page that says what a caret does.
			const carets = text.split('\n').filter((line) => line.includes('^1.0.0-rc'));
			const warned = carets.filter((line) => /doesn't give|used to say/.test(line));
			expect([file, carets]).toEqual([file, warned]);
		}
		expect(read('docs/consumer/drizzle.md')).toContain(`(\`${DRIZZLE_PEER_RANGE}\``);
	});
});
