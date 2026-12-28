/**
 * What browser code says of a feed is its name (SYNC-3): no table, filter, column list or parameter is in the generated tree,
 * so nothing there can be changed to ask for more. And what a project's `load: on_demand` and an entity called `session` do to it.
 */
import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';

import { loadTree } from './_tree';

const SMOKE = resolve(import.meta.dir, '../../../../test/smoke/fixtures-frontend');
/** Every generated file of the frontend smoke's set, which has parts, kinds and links, with `config` beside `mode: electric`. */
const treeOf = (config: object, change?: Parameters<typeof loadTree>[2]) => loadTree(SMOKE, { frontend: { sync: { mode: 'electric' } }, ...config }, change);

describe('the generated tree', () => {
	it('names no table, and tells the server nothing of a feed but its name', () => {
		const { files } = treeOf({ tables: { prefix: 'zz_' } });
		expect(files.size).toBeGreaterThan(50);
		// What a comment says of a table is no code a browser could send.
		const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
		const saying = [...files].flatMap(([path, text]) =>
			(code(text).match(/zz_\w*|\/v1\/shape|(?:^|[{,])\s*(?:params|where|columns|table|replica)\s*:|subset__/gm) ?? []).map((found) => `${path}: ${found}`),
		);
		expect(saying).toEqual([]);
	});

	it('asks for each feed in one place, at the address of every other request', () => {
		const { files } = treeOf({});
		expect([...files].filter(([, text]) => text.includes('/sync/shape')).map(([path]) => path)).toEqual(['sync/live.ts']);
		expect([...files].filter(([, text]) => /\bfetch\(/.test(text)).map(([path]) => path).sort()).toEqual(['api/client.ts', 'sync/live.ts']);
		expect([...files].filter(([, text]) => text.includes('getAuthorizationHeader()')).map(([path]) => path)).toEqual(['server.ts']);
	});
});

describe('an entity whose feed is loaded on demand', () => {
	it('is read over REST with its whole family, and what is live leaves its relations to it out, saying how to bring them in', () => {
		const { files, graph } = treeOf({}, { email: (yaml) => yaml.replace('  sync: electric', '  sync: { mode: electric, load: on_demand }') });
		for (const path of ['collections/communication.ts', 'collections/email.ts', 'collections/meeting.ts']) expect(files.get(path)).toContain('queryCollectionOptions');
		expect(files.get('collections/account.ts')).toContain('liveCollection');
		expect(files.get('sync/live.ts')).not.toMatch(/'(communications|emails|meetings)'/);
		expect(files.get('config.ts')).toContain("email: { mode: 'api' }");
		const said = graph!.warnings.filter((warning) => warning.includes("take 'load: on_demand' out of 'email'"));
		expect(said.length).toBeGreaterThan(0);
	});
});

describe('an entity called session', () => {
	it('keeps its row type in the root barrel, which then says where the component is', () => {
		const plain = treeOf({}).files.get('index.ts')!;
		expect(plain).toContain("export { Session, setSession } from './session';");
		const taken = treeOf({}, { party: (yaml) => yaml.replace('name: party', 'name: session').replace('plural: parties', 'plural: sessions') }, ).files.get('index.ts')!;
		expect(taken).toContain("export { setSession } from './session';");
		expect(taken).toContain("The component <Session> is in './session'");
	});
});
