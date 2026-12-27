/**
 * A search a caller can reach looks only in columns an answer holds (HIDDEN-1). Whoever can search by a value finds it out, on Nest
 * and on Hono alike, so any other search never generates.
 * Through the CLI, on each target: every command stops on it and writes nothing. Which columns those are: `derived/searches.test.ts`.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';

import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Doc = Record<string, unknown>;
const app = (http: string, generate = '') => `target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: ${http} }\n${generate}`;
const TARGETS: Readonly<Record<string, string>> = {
	Nest: '',
	'Hono, REST only': app('hono'),
	'Hono, tRPC': app('hono', 'generate: { trpc: true }\n'),
	'Hono, MCP': app('hono', 'generate: { mcp: true }\n'),
	'pattern-stack, no HTTP': app('none'),
};

function project(config: string, doc: Doc, ...beside: Doc[]) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'search-columns-'));
	dirs.push(root);
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: package\n${config}`);
	const at = ({ entity }: Doc) => path.join(root, 'entities', `${(entity as { name: string }).name}.yaml`);
	for (const each of [doc, ...beside]) fs.writeFileSync(at(each), yaml.stringify(each));
	return { root, file: at(doc) };
}
const filesIn = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).sort();
function codegen(cwd: string, ...args: string[]) {
	const { exitCode, stdout } = Bun.spawnSync(['bun', CLI, ...args, '--json'], { cwd, env: { ...process.env, NO_COLOR: '1' } });
	return { code: exitCode, json: JSON.parse(stdout.toString()) as Record<string, any> };
}

const contact = (search: Doc, more: Doc = {}): Doc => ({
	entity: { name: 'contact', plural: 'contacts' },
	behaviors: ['timestamps', 'external_id_tracking'],
	fields: { name: { type: 'string', required: true } },
	queries: [{ name: 'search', ...search }],
	...more,
});
const passes = (config: string, doc: Doc) => {
	const { root } = project(config, doc);
	grantEverything(root);
	expect(codegen(root, 'entity', 'validate').json).toMatchObject({ valid: true, errors: [] });
	expect(codegen(root, 'entity', 'new', '--all', '--dry-run').code).toBe(0);
};

describe('a search that names a column no answer holds', () => {
	for (const [target, config] of Object.entries(TARGETS)) {
		it(`${target}: stops every command, for a filter and for its text, and nothing is written`, () => {
			const { root, file } = project(config, contact({ filters: ['name', 'provider'], search: 'provider' }));
			const before = filesIn(root);
			const why = "which no answer of 'contact' holds: 'external_id_tracking' keeps it on the server. Whoever can search by a value finds it out. What to do instead:";
			const chosen = ['filter by a column an answer holds: id, name, external_id, created_at, updated_at', 'look in a text column an answer holds: name, external_id'];
			const said = [
				`'contact': its search filters by 'provider' ('queries[0].filters'), ${why}`,
				`'contact': its search looks for text in 'provider' ('queries[0].search'), ${why}`,
			];
			const details = (choose: string) => [
				choose,
				"or write a route of your own over the contact service, which says who may ask",
				`or, if only your own code searches, set 'generate: { commands: false }' at the top level`,
			];

			const validated = codegen(root, 'entity', 'validate');
			expect(validated.code).toBe(1);
			expect(validated.json.errors).toEqual(said.map((message, i) => ({ path: file, message: [message, ...details(chosen[i]!).map((d) => `  • ${d}`)].join('\n') })));
			for (const dry of [['--dry-run'], []]) {
				const generated = codegen(root, 'entity', 'new', '--all', '--force', ...dry);
				expect(generated.code).toBe(1);
				expect(generated.json).toMatchObject({ stopped: 'pre-flight', failed: said.map((message, i) => ({ name: 'contact.yaml', file, message, details: details(chosen[i]!) })) });
			}
			expect(filesIn(root)).toEqual(before);
		}, 60_000);

		it(`${target}: passes once only the app's own code can search`, () => {
			passes(config, contact({ filters: ['name', 'provider'], search: 'provider' }, { generate: { commands: false } }));
		}, 60_000);
	}

	it("pattern-stack: 'api: false' alone still leaves the command, so it stops", () => {
		const { root } = project(TARGETS['Hono, REST only']!, contact({ filters: ['provider'] }, { api: false }));
		expect(codegen(root, 'entity', 'validate').code).toBe(1);
	}, 60_000);

	it('a link between two entities is one like any other: refused open, by its synced and by its encrypted column', () => {
		const end = (name: string): Doc => ({ entity: { name, plural: `${name}s` }, fields: { title: { type: 'string' } } });
		const link = (fields: Doc, search: Doc): Doc => ({
			entity: { name: 'note_tag', plural: 'note_tags' },
			behaviors: ['external_id_tracking'],
			fields,
			relationships: Object.fromEntries(['note', 'tag'].map((target) => [target, { type: 'belongs_to', target, foreign_key: `${target}_id` }])),
			unique_indexes: [{ fields: ['note_id', 'tag_id'], natural_key: true }],
			queries: [{ name: 'search', ...search }],
		});
		const refused = (fields: Doc, search: Doc) => {
			const { root } = project(TARGETS['Hono, MCP']!, link(fields, search), end('note'), end('tag'));
			grantEverything(root);
			return (codegen(root, 'entity', 'validate').json.errors as { message: string }[]).map((e) => e.message);
		};
		expect(refused({}, { filters: ['provider'], search: 'provider' })).toEqual([
			expect.stringContaining("'note_tag': its search filters by 'provider'"),
			expect.stringContaining("'note_tag': its search looks for text in 'provider'"),
		]);
		expect(refused({ seal_encrypted: { type: 'string' } }, { filters: ['external_id'] })).toEqual([expect.stringContaining("'note_tag' would give out seal_encrypted")]);
		expect(refused({}, { filters: ['external_id'] })).toEqual([]);
	}, 60_000);

	it("a family child: its base's column is refused as a base's (R7), whichever it is", () => {
		const base = { ...contact({ filters: ['name'] }), discriminator: 'kind', fields: { name: { type: 'string', required: true }, kind: { type: 'enum', choices: ['person'], required: true } } };
		const { root } = project(TARGETS.Nest!, base);
		const person = { entity: { name: 'person', plural: 'people' }, inherits: 'contact', fields: { nickname: { type: 'string' } }, queries: [{ name: 'search', filters: ['provider'] }] };
		fs.writeFileSync(path.join(root, 'entities', 'person.yaml'), yaml.stringify(person));
		const { code, json } = codegen(root, 'entity', 'validate');
		expect(code).toBe(1);
		expect(JSON.stringify(json.errors)).toContain("R7 — a query on 'person' names 'provider', a column of its base 'contact'");
	}, 60_000);

	it('on a target that generates tables only, there is no search to refuse', () => {
		const { root } = project('target: { database: sqlite, orm: drizzle }\n', contact({ filters: ['provider'] }));
		expect(codegen(root, 'entity', 'validate').json).toMatchObject({ valid: true, errors: [] });
	}, 60_000);
});

describe('a search over an encrypted column', () => {
	const vault = (more: Doc = {}): Doc => ({
		entity: { name: 'vault', plural: 'vaults' },
		fields: { label: { type: 'string', required: true }, token_encrypted: { type: 'string', required: true } },
		queries: [{ name: 'search', filters: ['label', 'token_encrypted'], search: 'token_encrypted' }],
		...more,
	});
	/** What was generated that can be reached from outside and says `search`. */
	const reached = (root: string) =>
		filesIn(root).filter((f) => /\.(controller|routes|commands)\.ts$|generated\/(commands|http|trpc|mcp)\.ts$/.test(f) && /search/i.test(fs.readFileSync(path.join(root, f), 'utf8')));

	for (const [target, config] of Object.entries(TARGETS)) {
		it(`${target}: open, the entity is refused; closed, nothing outside the app reaches the search`, () => {
			expect(codegen(project(config, vault()).root, 'entity', 'validate').code).toBe(1);
			const { root } = project(config, vault({ api: false, generate: { commands: false } }));
			grantEverything(root);
			expect(codegen(root, 'entity', 'new', '--all').code).toBe(0);
			expect(filesIn(root).some((f) => f.endsWith('use-cases/search-vaults.use-case.ts'))).toBe(true);
			expect(reached(root)).toEqual([]);
		}, 60_000);

		it(`${target}: 'generate: { commands: false }' alone leaves nothing outside the app that reaches a search`, () => {
			const { root } = project(config, contact({ filters: ['provider'], search: 'provider' }, { generate: { commands: false } }));
			grantEverything(root);
			expect(codegen(root, 'entity', 'new', '--all').code).toBe(0);
			expect(filesIn(root).some((f) => f.endsWith('use-cases/search-contacts.use-case.ts'))).toBe(true);
			expect(reached(root)).toEqual([]);
		}, 60_000);
	}

	it('the check sees a search that is open', () => {
		const open = { entity: { name: 'note', plural: 'notes' }, fields: { title: { type: 'string' } }, queries: [{ name: 'search', filters: ['title'] }] };
		for (const config of [TARGETS.Nest!, TARGETS['Hono, MCP']!]) {
			const { root } = project(config, open);
			grantEverything(root);
			expect(codegen(root, 'entity', 'new', '--all').code).toBe(0);
			expect(reached(root).length).toBeGreaterThan(0);
		}
	}, 60_000);
});
