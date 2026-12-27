/**
 * `<generated>/trpc.ts` (TRPC-1): a golden over a set that has every kind of command, and what the emitter refuses.
 * Regenerate: `UPDATE_TRPC_GOLDEN=1 bun test src/__tests__/emitters/ways-in/trpc.test.ts`, then read the diff.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { deriveDays } from '../../../derived/api/days';
import { loadProjectApiContext } from '../../../derived/api/project';
import { planComposition } from '../../../emitters/composition/emit-composition';
import type { WayIn } from '../../../schema/expose';

const GOLDEN = path.join(import.meta.dir, '../../../../test/trpc-golden/trpc.ts');
const ROOT = '/app/src';
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function relationsOf(yamls: readonly string[]) {
	const entitiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trpc-'));
	dirs.push(entitiesDir);
	for (const yaml of yamls) fs.writeFileSync(path.join(entitiesDir, `${/name: (\w+)/.exec(yaml)![1]}.yaml`), yaml);
	return loadProjectApiContext(ROOT, null, { entitiesDir, junctionsDir: '/nonexistent/junctions', relationshipsDir: '/nonexistent/relationships' }).relations;
}

function generated(yamls: readonly string[], waysIn: readonly WayIn[] = ['rest', 'trpc']): Map<string, string> {
	const files = planComposition({
		relations: relationsOf(yamls),
		modulesDir: `${ROOT}/modules`,
		generatedDir: `${ROOT}/generated`,
		drizzleTypeImport: '@shared/types/drizzle',
		commandsImport: '@shared/commands',
		runtimeImport: (module: string) => `@shared/${module}`,
		waysIn,
		openApiImport: '@shared/openapi',
		access: { source: 'config', coreImport: '@shared/access/index' },
		banner: '// @generated',
		http: { name: 'hono', runtimeImport: '@shared/http/hono', requesterImport: '@shared/requester' },
		dryRun: true,
	});
	return new Map(files.map((f) => [path.basename(f.path), f.content]));
}

const entity = (name: string, plural: string, { head = '', fields = '', rest = '' }: { head?: string; fields?: string; rest?: string } = {}) =>
	`entity:\n  name: ${name}\n  plural: ${plural}\n${head}fields:\n  title:\n    type: string\n    required: true\n${fields}${rest}`;

const SET = [
	entity('project', 'projects', { head: '  context: work\n', fields: '  due_on:\n    type: date\n', rest: 'queries:\n  - by: [title]\n  - name: search\n    filters: [title]\n    search: title\n' }),
	entity('work_order', 'work_orders', {
		head: '  context: work\n',
		rest: 'relationships:\n  project:\n    type: belongs_to\n    target: project\n    foreign_key: project_id\n',
	}),
	// tRPC refuses a router named `call`; the plural is not it.
	entity('call', 'calls'),
	entity('reading', 'readings', { rest: 'generate:\n  writes: false\n' }),
	entity('ledger', 'ledgers', { head: '  expose: [rest]\n' }),
	entity('secret', 'secrets', { rest: 'api: false\n' }),
	entity('hush', 'hushes', { rest: 'generate:\n  commands: false\n' }),
];

describe('the generated tRPC router', () => {
	it('is a procedure per exposed command, as the golden holds it', () => {
		const text = generated(SET).get('trpc.ts')!;
		if (process.env.UPDATE_TRPC_GOLDEN) fs.writeFileSync(GOLDEN, text);
		expect(text).toBe(fs.readFileSync(GOLDEN, 'utf8'));
	});

	it('leaves out an entity hidden from tRPC, one with no way in, and one with no commands', () => {
		const text = generated(SET).get('trpc.ts')!;
		for (const hidden of ['ledger', 'secret', 'hush']) expect(text).not.toContain(hidden);
		// The same set with nothing hidden has it: what is tested is the line, not the name.
		expect(generated([entity('ledger', 'ledgers')]).get('trpc.ts')).toContain('ledgers: router({');
	});

	it('is written, and mounted, only when the project turns it on', () => {
		const off = generated(SET.filter((y) => !y.includes('expose:')), ['rest']);
		expect(off.has('trpc.ts')).toBe(false);
		expect(off.get('http.ts')).not.toContain('trpc');
		const on = generated(SET).get('http.ts')!;
		expect(on).toContain("import { trpcHandler } from './trpc';");
		expect(on).toContain("mountWayIn(http, { path: '/trpc', prefix, handler: trpcHandler(app, options.requester ?? null) });");
	});

	it('names an entity exposed to tRPC alone among those that need to know who is asking', () => {
		const http = generated([entity('draft', 'drafts', { head: '  expose: [trpc]\n', rest: 'behaviors:\n  - user_tracking\n' })]).get('http.ts')!;
		expect(http).toContain("noRequesterStep(['draft'])");
		expect(http).not.toContain('draftRoutes');
	});

	it("refuses an entity routed where the router is mounted, unless it has no routes", () => {
		expect(() => generated([entity('procedure', 'trpc')])).toThrow(/tRPC: it is mounted at '\/trpc', where entity 'procedure' has its routes/);
		expect(() => generated([entity('procedure', 'trpc', { head: '  expose: [trpc]\n' })])).not.toThrow();
	});

	it('refuses a plural tRPC keeps for itself, naming the entity', () => {
		for (const plural of ['call', 'then', 'apply']) {
			expect(() => generated([entity('thing', plural)])).toThrow(new RegExp(`entity 'thing' would be '${plural}\\.`));
		}
	});
});

describe('where a result holds a day with no time', () => {
	it('is each table with one, and each relation that leads to one', () => {
		expect(deriveDays(relationsOf(SET))).toEqual({
			projects: { days: ['dueOn'], relations: {} },
			work_orders: { days: [], relations: { project: 'projects' } },
		});
	});

	it('a day no field declares is one too: the column a match: copies from its target', () => {
		const shift = entity('shift', 'shifts', { fields: '  works_on:\n    type: date\n    required: true\n' });
		const slot = entity('slot', 'slots', {
			rest: 'relationships:\n  shift:\n    type: belongs_to\n    target: shift\n    foreign_key: shift_id\n    match: { shift_day: works_on }\n',
		});
		const days = deriveDays(relationsOf([shift, slot]));
		expect(days.shifts!.days).toEqual(['worksOn']);
		expect(days.slots).toEqual({ days: ['shiftDay'], relations: { shift: 'shifts' } });
	});

	it("a family child's row carries its base's", () => {
		const document = 'entity:\n  name: document\n  plural: documents\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    required: true\n    choices: [memo]\n  signed_on:\n    type: date\n';
		const days = deriveDays(relationsOf([document, entity('memo', 'memos', { fields: '  sent_on:\n    type: date\n', rest: 'inherits: document\n' })]));
		expect(days.memos!.days).toEqual(['signedOn', 'sentOn']);
		expect(days.documents!.days).toEqual(['signedOn']);
	});
});
