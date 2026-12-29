/**
 * `codegen project sync`, the pre-flight that refuses an entity which cannot have a feed, and the `entity new` /
 * `junction new` post-step that writes and removes `<generated>/sync/electric.sql` (SYNC-1). Each test runs the real
 * command on a small project and asserts the subject (the entity, the file), the exit code and the disk. What a real
 * database answers is `test/integration/project-sync.integration.test.ts`'s.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cli } from 'clipanion';
import yaml from 'yaml';

import entityNoun from '../../cli/commands/entity.js';
import junctionNoun from '../../cli/commands/junction.js';
import projectNoun from '../../cli/commands/project.js';
import type { SyncStepReport } from '../../cli/shared/project-sync.js';
import { setJsonMode } from '../../cli/ui/json.js';
import type { ProjectSync } from '../../derived/sync/index.js';
import { grantEverything } from '../../../test/_grant-everything';

// Each `entity new` runs hygen once per entity.
setDefaultTimeout(180_000);

const tempDirs: string[] = [];
afterEach(() => {
	setJsonMode(false);
	for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
	tempDirs.length = 0;
});

type Doc = Record<string, unknown>;
const note = (block: Doc = {}, extra: Doc = {}): Doc => ({ entity: { name: 'note', plural: 'notes', ...block }, fields: { title: { type: 'string', required: true } }, ...extra });
const tag = (block: Doc = {}): Doc => ({ entity: { name: 'tag', plural: 'tags', ...block }, fields: { label: { type: 'string', required: true } } });

/** A project with a frontend whose entities sync unless they say otherwise. */
const ELECTRIC: Doc = { generate: { frontend: true }, frontend: { sync: { mode: 'electric' } } };

function mkProject(entities: Doc[], config: Doc = {}): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-sync-'));
	tempDirs.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), yaml.stringify({ paths: { entities: 'entities' }, ...config }));
	fs.mkdirSync(path.join(root, 'entities'));
	for (const doc of entities) writeEntity(root, doc);
	grantEverything(root);
	return root;
}
function writeEntity(root: string, doc: Doc): void {
	fs.writeFileSync(path.join(root, 'entities', `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));
}

async function run(argv: string[], root: string): Promise<{ code: number; out: string }> {
	const cli = new Cli({ binaryName: 'codegen', binaryVersion: '0.0.0' });
	for (const Cls of [...entityNoun.commandClasses, ...junctionNoun.commandClasses, ...projectNoun.commandClasses]) cli.register(Cls);
	const chunks: string[] = [];
	const push = (...args: unknown[]) => {
		chunks.push(args.map((a) => String(a)).join(' ') + '\n');
	};
	const orig = { write: process.stdout.write.bind(process.stdout), log: console.log, warn: console.warn, error: console.error };
	process.stdout.write = ((data: string | Uint8Array) => {
		chunks.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}) as typeof process.stdout.write;
	console.log = push;
	console.warn = push;
	console.error = push;
	try {
		const code = await cli.run([...argv, '--cwd', root]);
		return { code, out: chunks.join('') };
	} finally {
		process.stdout.write = orig.write;
		console.log = orig.log;
		console.warn = orig.warn;
		console.error = orig.error;
		setJsonMode(false);
	}
}

const NEW = ['entity', 'new', '--all', '--force'];
const sqlFile = (root: string) => path.join(root, 'src/generated/sync/electric.sql');
/** The feeds' routes under Nest (SYNC-2). */
const routeFiles = (root: string) => ['feeds.ts', 'sync.module.ts'].map((f) => path.join(path.dirname(sqlFile(root)), f));
/** What `electric.sql` gives Electric: all of it, but for the end, which takes back the project's other tables by name. */
const given = (root: string) => {
	const [gives, ...takes] = fs.readFileSync(sqlFile(root), 'utf8').split('DO $$ DECLARE t regclass;');
	return { gives: gives!, takes: takes.join('') };
};
const syncOf = (out: string) => (JSON.parse(out) as { sync: SyncStepReport }).sync;
const PERSONAL = note({ sync: 'electric' }, { behaviors: ['user_tracking'] });

describe('project sync', () => {
	test('prints each feed; with no database, --check exits 0 and says it was not checked, never OK', async () => {
		const { code, out } = await run(['project', 'sync', '--check'], mkProject([note({ sync: { mode: 'electric', load: 'on_demand' } }), tag()]));
		expect(code).toBe(0);
		expect(out).toContain('Feeds (1)');
		expect(out).toMatch(/notes\s+notes\s+on demand\s+none\s+note\.read\s+notes/);
		expect(out).toContain('database not checked');
		expect(out).not.toContain('[OK]');
	});

	test('with nothing that syncs, says so and how to start', async () => {
		const { code, out } = await run(['project', 'sync', '--check'], mkProject([note()]));
		expect(code).toBe(0);
		expect(out).toContain("No feeds: no entity syncs. Write 'sync: electric' on an entity");
	});

	test('an entity that cannot have a feed is printed, and fails --check', async () => {
		const root = mkProject([PERSONAL, tag({ sync: 'electric' })]);
		const viewed = await run(['project', 'sync'], root);
		expect(viewed.code).toBe(0);
		expect(viewed.out).toContain('entity note: each of its rows belongs to one person (user_tracking)');
		const checked = await run(['project', 'sync', '--check'], root);
		expect(checked.code).toBe(1);
		expect(checked.out).toContain("Write 'sync: api' on note.");
	});

	test('--json carries the derivation, its issues, and that no database was checked', async () => {
		const { code, out } = await run(['project', 'sync', '--check', '--json'], mkProject([PERSONAL, tag({ sync: 'electric' })]));
		expect(code).toBe(1);
		const payload = JSON.parse(out) as { command: string; ok: boolean; database: string; sync: ProjectSync };
		expect(payload).toMatchObject({ command: 'project sync', ok: false, database: 'not_checked' });
		expect(payload.sync.feeds.map((f) => f.id)).toEqual(['tags']);
		expect(payload.sync.issues.map((i) => [i.rule, i.name])).toEqual([['user_rows', 'note']]);
	});

	test('a database that cannot be reached fails, and says so in --json', async () => {
		// Port 1 is never a Postgres: the driver refuses at once.
		// `localhost` is two addresses on most machines, which the driver reports as one error with no message.
		for (const host of ['127.0.0.1', 'localhost']) {
			const url = `postgres://nobody:hunter2@${host}:1/none`;
			const { code, out } = await run(['project', 'sync', '--json', '--database-url', url], mkProject([note({ sync: 'electric' })]));
			expect(code).toBe(1);
			const payload = JSON.parse(out) as { status: string; error: string };
			expect(payload.status).toBe('error');
			expect(payload.error).toContain('ECONNREFUSED');
			expect(out).not.toContain('hunter2');
		}
	});

	test('a definition that does not validate is an error envelope in --json, never an empty stdout', async () => {
		const { code, out } = await run(['project', 'sync', '--json'], mkProject([note({ expose: ['electric'] })]));
		expect(code).toBe(1);
		const payload = JSON.parse(out) as { status: string; error: string };
		expect(payload.status).toBe('error');
		expect(payload.error).toContain("write 'sync: electric' under entity:");
	});
});

describe('the pre-flight', () => {
	test('entity new refuses an entity that cannot have a feed before anything is written, naming its file', async () => {
		const root = mkProject([PERSONAL]);
		for (const argv of [NEW, [...NEW, '--dry-run']]) {
			const { code, out } = await run(argv, root);
			expect(code).toBe(1);
			expect(out).toContain('note.yaml');
			expect(out).toContain("Write 'sync: api' on note.");
			expect(out).toContain('user_tracking');
			expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
		}
	});

});

/**
 * One small set per refusal. `entity new` refuses each; doing what the messages say, and nothing else, makes it generate.
 */
describe('following a refusal’s message generates', () => {
	const MINE = { behaviors: ['user_tracking'] };
	const doc = (name: string, block: Doc = {}, extra: Doc = {}): Doc => ({ entity: { name, plural: `${name}s`, ...block }, fields: { label: { type: 'string', required: true } }, ...extra });
	const edge = (type: 'belongs_to' | 'part_of', to: string, inverse?: string): Doc => ({ relationships: { [to]: { type, target: to, foreign_key: `${to}_id`, ...(inverse ? { inverse } : {}) } } });
	const family = (block: Doc, extra: Doc = {}): Doc[] => [
		{ entity: { name: 'asset', plural: 'assets', ...block }, discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['image', 'scan'], required: true } }, ...extra },
		doc('image', block, { inherits: 'asset' }),
		doc('scan', block, { inherits: 'asset' }),
	];
	const E = { sync: 'electric' };
	const FRONTEND: Doc = ELECTRIC;

	const CASES: Record<string, { entities: Doc[]; config?: Doc; junctions?: [string, string][]; told: string[]; still: string[] }> = {
		'a personal entity that says it syncs': { entities: [doc('view', E, MINE), doc('tag', E)], told: ['view'], still: ['tags'] },
		'one that syncs by the project’s default, and not what refers to it': {
			entities: [doc('view', {}, MINE), doc('pin', {}, edge('belongs_to', 'view')), doc('mark', E, edge('part_of', 'pin', 'marks')), doc('tag')],
			config: FRONTEND,
			told: ['view'],
			still: ['marks', 'pins', 'tags'],
		},
		'a part of a personal owner that is itself `api`': {
			entities: [doc('view', { sync: 'api' }, MINE), doc('pin', E, edge('part_of', 'view', 'pins')), doc('tag', E)],
			told: ['pin'],
			still: ['tags'],
		},
		'one reached through a junction': {
			entities: [doc('view', {}, MINE), doc('tag'), doc('person')],
			config: FRONTEND,
			junctions: [['tag', 'view']],
			told: ['view'],
			still: ['persons', 'tags'],
		},
		'a family whose base is personal, and not what refers to a kind': {
			entities: [...family({}, MINE), doc('task', {}, edge('belongs_to', 'image')), doc('tag')],
			config: FRONTEND,
			told: ['asset', 'image', 'scan'],
			still: ['tags', 'tasks'],
		},
		'a base with no API that says it syncs': {
			entities: [...family(E, { api: false }), doc('tag', E)],
			told: ['asset', 'image', 'scan'],
			still: ['tags'],
		},
		'a database Electric cannot follow': {
			entities: [doc('view', E), doc('tag')],
			config: { target: { database: 'sqlite', orm: 'drizzle' } },
			told: ['view'],
			still: [],
		},
	};

	for (const [what, c] of Object.entries(CASES)) {
		test(what, async () => {
			const root = mkProject(c.entities, c.config);
			fs.mkdirSync(path.join(root, 'junctions'));
			for (const between of c.junctions ?? []) fs.writeFileSync(path.join(root, 'junctions', `${between.join('_')}.yaml`), yaml.stringify({ pattern: 'Junction', between }));

			const refused = await run(NEW, root);
			expect(refused.code).toBe(1);
			expect(fs.existsSync(path.join(root, 'src'))).toBe(false);

			const told = new Set([...refused.out.matchAll(/Write 'sync: api' on ([^.]+)\./g)].flatMap((m) => m[1]!.split(/, | and /)));
			expect([...told].sort()).toEqual(c.told);
			for (const entity of c.entities) {
				const block = entity.entity as { name: string };
				if (told.has(block.name)) writeEntity(root, { ...entity, entity: { ...block, sync: 'api' } });
			}
			const { code, out } = await run([...NEW, '--json'], root);
			expect(code).toBe(0);
			expect(syncOf(out).feeds).toEqual(c.still);
		});
	}
});

describe('nothing is a live feed until the project, or an entity, says so', () => {
	const FRONTEND: Doc = { generate: { frontend: true } };
	const ASK = "frontend: { sync: { mode: electric } }";
	const collection = (root: string, name: string) => fs.readFileSync(path.join(root, 'apps/frontend/src/generated/collections', `${name}.ts`), 'utf8');
	const barrel = (root: string) => fs.readFileSync(path.join(root, 'src/generated/modules.ts'), 'utf8');
	const linked = (root: string) => {
		fs.mkdirSync(path.join(root, 'junctions'));
		fs.writeFileSync(path.join(root, 'junctions', 'note_tag.yaml'), 'pattern: Junction\nbetween: [note, tag]\n');
		return root;
	};

	test('a project with a frontend that says nothing: no feed, no file, no route, REST collections, and the one line to write', async () => {
		const root = linked(mkProject([note(), tag()], FRONTEND));
		const { code, out } = await run(NEW, root);
		expect(code).toBe(0);
		expect(out.split(ASK)).toHaveLength(2);
		expect(out).not.toContain('live feeds:');
		expect(fs.existsSync(path.join(root, 'src/generated/sync'))).toBe(false);
		expect(barrel(root)).not.toContain('SyncModule');
		for (const name of ['note', 'tag']) {
			expect(collection(root, name)).toContain('queryCollectionOptions');
			expect(collection(root, name)).not.toContain('electric');
		}
		expect(syncOf((await run([...NEW, '--json'], root)).out)).toEqual({ feeds: [], files: [], removed: [], warnings: [] });
	});

	test('the same project with that line: every entity and the link, named, with how to keep one out', async () => {
		const root = linked(mkProject([note(), tag()], ELECTRIC));
		const { code, out } = await run(NEW, root);
		expect(code).toBe(0);
		expect(out).toContain("sync: live feeds, by the project's default: notes, tags, note_tags. 'sync: api' on an entity keeps it out, and its links with it");
		expect(out).not.toContain(ASK);
		expect(fs.existsSync(sqlFile(root))).toBe(true);
		expect(routeFiles(root).every((f) => fs.existsSync(f))).toBe(true);
		expect(barrel(root)).toContain('SyncModule');
		expect(collection(root, 'note')).toContain('liveCollection');
	});

	test('a project that says nothing and one entity that does: exactly that one, loaded as it says', async () => {
		const root = mkProject([note({ sync: { mode: 'electric', load: 'on_demand' } }), tag()], FRONTEND);
		const { code, out } = await run(NEW, root);
		expect(code).toBe(0);
		expect(out).toContain('sync: live feeds: notes');
		expect(out).not.toMatch(/by the project's default|no live feeds/);
		expect(syncOf((await run([...NEW, '--json'], root)).out).feeds).toEqual(['notes']);
		expect(fs.readFileSync(routeFiles(root)[0]!, 'utf8')).not.toContain('tags');
		// Its feed is there, on demand; the browser reads it over REST until it can ask that way.
		expect(collection(root, 'note')).toContain('queryCollectionOptions');
		expect(collection(root, 'tag')).toContain('queryCollectionOptions');
	});

	test('two that do, joined by a link: the link with them, though the project says nothing, or `api`', async () => {
		for (const config of [FRONTEND, { ...FRONTEND, frontend: { sync: { mode: 'api' } } }]) {
			const root = linked(mkProject([note({ sync: 'electric' }), tag({ sync: 'electric' })], config));
			const { code, out } = await run(NEW, root);
			expect(code).toBe(0);
			expect(out).toContain('sync: live feeds: notes, tags, note_tags');
			expect(fs.readFileSync(sqlFile(root), 'utf8')).toContain('ALTER TABLE "note_tags" REPLICA IDENTITY FULL;');
			expect(collection(root, 'note-tag')).toContain('liveCollection');
		}
	});

	test('one that does and one that does not, joined by a link: the one, without the link, naming the entity to write it on', async () => {
		const root = linked(mkProject([note({ sync: 'electric' }), tag()], FRONTEND));
		const { code, out } = await run(NEW, root);
		expect(code).toBe(0);
		expect(out).toMatch(/sync: live feeds: notes$/m);
		expect(out).toContain("note.noteTags: the link 'note_tag' is not live");
		expect(out).toContain("To bring it in, write 'sync: electric' on 'tag'");
		expect(collection(root, 'note')).toContain('liveCollection');
		expect(fs.existsSync(path.join(root, 'apps/frontend/src/generated/collections/note-tag.ts'))).toBe(false);
	});

	test('a link and an entity whose feeds would have one name: refused before anything is written, naming both', async () => {
		const label = { entity: { name: 'label', plural: 'note_tags', table: 'labels', sync: 'electric' }, fields: { text: { type: 'string', required: true } } };
		const root = linked(mkProject([note({ sync: 'electric' }), tag({ sync: 'electric' }), label]));
		const { code, out } = await run(NEW, root);
		expect(code).toBe(1);
		expect(out).toContain('sync: junction note_tag: its feed would be named note_tags, and so is the feed of the entity label.');
		expect(fs.existsSync(path.join(root, 'src/modules'))).toBe(false);
	});

	test('two kept out of a project that says electric: their link stays out with them, in the browser too, and nothing is said', async () => {
		const label = { entity: { name: 'label', plural: 'labels' }, fields: { text: { type: 'string', required: true } } };
		const root = linked(mkProject([note({ sync: 'api' }), tag({ sync: 'api' }), label], ELECTRIC));
		const { code, out } = await run(NEW, root);
		expect(code).toBe(0);
		expect(out).toContain("live feeds, by the project's default: labels. 'sync: api' on an entity keeps it out, and its links with it");
		expect(out).not.toContain('note_tag:');
		expect(given(root).gives).not.toContain('note_tags');
		expect(fs.existsSync(path.join(root, 'apps/frontend/src/generated/collections/note-tag.ts'))).toBe(false);
	});

	test('a project that says `api`, on itself or on an entity, or has no frontend, is not asked', async () => {
		for (const root of [
			mkProject([tag()], { ...FRONTEND, frontend: { sync: { mode: 'api' } } }),
			mkProject([tag({ sync: 'api' })], FRONTEND),
			mkProject([tag()]),
		]) {
			const { code, out } = await run(NEW, root);
			expect(code).toBe(0);
			expect(out).not.toMatch(/live feeds/);
		}
	});
});

describe('`api: false` means no feed and no browser collection, whatever the project’s mode', () => {
	/** Every file `entity new` wrote outside the entity's own backend module, by its path under the project. */
	const emitted = (root: string) =>
		(fs.readdirSync(root, { recursive: true, encoding: 'utf8' }) as string[])
			.filter((f) => /^(apps|src\/generated)\/.*\.(ts|tsx|sql)$/.test(f))
			.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')] as const);

	for (const mode of ['api', 'electric']) {
		const config = { generate: { frontend: true }, frontend: { sync: { mode } } };
		const secret = (block: Doc = {}): Doc => ({ entity: { name: 'ledger', plural: 'ledgers', ...block }, api: false, fields: { label: { type: 'string', required: true } } });

		test(`${mode}: entity new writes neither for it, and both for the entity beside it`, async () => {
			const root = mkProject([secret(), tag({ sync: 'electric' }), note()], config);
			const { code, out } = await run([...NEW, '--json'], root);
			expect(code).toBe(0);
			expect(syncOf(out).feeds).toEqual(mode === 'electric' ? ['notes', 'tags'] : ['tags']);

			const files = emitted(root);
			const browser = files.filter(([f]) => f.startsWith('apps/'));
			expect(browser.map(([f]) => path.basename(f))).toContain('tag.ts');
			for (const [file, text] of browser) {
				expect(file).not.toContain('ledger');
				expect(text, file).not.toMatch(/ledger/i);
			}
			// The file gives Electric nothing of it, and takes back what an earlier one gave.
			expect(given(root).gives).not.toMatch(/ledger/i);
			expect(given(root).gives).toContain('"tags"');
			expect(given(root).takes).toContain(`'"ledgers"'`);
			expect(given(root).takes).not.toContain('"tags"');
			// It is generated all the same: its table and its service are there.
			expect(fs.existsSync(path.join(root, 'src/modules/ledgers/ledger.entity.ts'))).toBe(true);
		});

		test(`${mode}: saying \`sync: electric\` on it stops entity new`, async () => {
			const root = mkProject([secret({ sync: 'electric' }), tag()], config);
			const { code, out } = await run(NEW, root);
			expect(code).toBe(1);
			expect(out).toContain("it says 'sync: electric', and its 'api:' is off");
			expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
		});
	}
});

describe('the post-step', () => {
	test('writes electric.sql while an entity syncs, and removes it once none does', async () => {
		const root = mkProject([note({ sync: 'electric' }), tag()]);
		const planned = await run([...NEW, '--dry-run', '--json'], root);
		expect(planned.code).toBe(0);
		expect(syncOf(planned.out)).toEqual({ feeds: ['notes'], files: [sqlFile(root), ...routeFiles(root)], removed: [], warnings: [] });
		expect(fs.existsSync(sqlFile(root))).toBe(false);

		expect((await run(NEW, root)).code).toBe(0);
		expect(given(root).gives).toContain('ALTER TABLE "notes" REPLICA IDENTITY FULL;');
		expect(given(root).gives).not.toContain('"tags"');
		// Of the project's own tables, the ones no feed reads: with none, the file takes nothing back.
		expect(given(root).takes.match(/"tags"/g)).toHaveLength(2);
		expect(given(root).takes).not.toContain('"notes"');

		writeEntity(root, note());
		const dry = await run([...NEW, '--dry-run', '--json'], root);
		expect(syncOf(dry.out)).toEqual({ feeds: [], files: [], removed: [sqlFile(root), ...routeFiles(root)], warnings: [] });
		expect(fs.existsSync(sqlFile(root))).toBe(true);
		// With the file gone nothing takes back what it gave a database, so the run says what does.
		expect((await run([...NEW, '--dry-run'], root)).out).toContain('For the statements that end it: codegen project sync --check --database-url <url>');
		const { code, out } = await run([...NEW, '--json'], root);
		expect(code).toBe(0);
		expect(syncOf(out)).toEqual({ feeds: [], files: [], removed: [sqlFile(root), ...routeFiles(root)], warnings: [] });
		expect(fs.existsSync(sqlFile(root))).toBe(false);
	});

	test('never removes or overwrites a file codegen did not write: when an entity syncs, it stops and names it', async () => {
		const root = mkProject([note()]);
		fs.mkdirSync(path.dirname(sqlFile(root)), { recursive: true });
		fs.writeFileSync(sqlFile(root), '-- mine\n');
		const { code, out } = await run([...NEW, '--json'], root);
		expect(code).toBe(0);
		expect(syncOf(out).removed).toEqual([]);
		writeEntity(root, note({ sync: 'electric' }));
		for (const argv of [NEW, [...NEW, '--dry-run']]) {
			const refused = await run(argv, root);
			expect(refused.code).toBe(1);
			expect(refused.out).toContain(`${sqlFile(root)} was not written by codegen`);
			expect(refused.out).not.toContain('generating note');
		}
		expect(fs.readFileSync(sqlFile(root), 'utf8')).toBe('-- mine\n');
	});

	test('a junction one of whose ends has no way in is a warning, printed and in --json; so is a load the browser does not read', async () => {
		const root = mkProject([note({ sync: { mode: 'electric', load: 'on_demand' } }), { ...tag(), api: false }], ELECTRIC);
		fs.mkdirSync(path.join(root, 'junctions'));
		fs.writeFileSync(path.join(root, 'junctions', 'note_tag.yaml'), 'pattern: Junction\nbetween: [note, tag]\n');
		const text = await run(NEW, root);
		expect(text.code).toBe(0);
		expect(text.out).toContain("sync: junction note_tag: its links are not a live feed, because tag is not one ('api:' is off on it");
		expect(text.out).toContain("sync: entity note: 'load: on_demand' is not read in the browser yet");
		const { out } = await run([...NEW, '--json'], root);
		expect(syncOf(out).warnings.map((w) => [w.rule, w.name])).toEqual([
			['on_demand_in_browser', 'note'],
			['junction_rows', 'note_tag'],
		]);
		const printed = await run(['project', 'sync', '--check'], root);
		expect(printed.code).toBe(0);
		expect(printed.out).toContain('junction note_tag');
	});

	test('a junction whose ends both have a way in has a feed, in electric.sql and in what the command prints', async () => {
		const root = mkProject([note(), tag()], ELECTRIC);
		fs.mkdirSync(path.join(root, 'junctions'));
		fs.writeFileSync(path.join(root, 'junctions', 'note_tag.yaml'), 'pattern: Junction\nbetween: [note, tag]\n');
		const { code, out } = await run([...NEW, '--json'], root);
		expect(code).toBe(0);
		expect(syncOf(out)).toMatchObject({ feeds: ['notes', 'tags', 'note_tags'], warnings: [] });
		expect(fs.readFileSync(sqlFile(root), 'utf8')).toContain('ALTER TABLE "note_tags" REPLICA IDENTITY FULL;');
		expect((await run(['project', 'sync'], root)).out).toMatch(/note_tags +note_tags +whole +none +note\.read or tag\.read +note_tags/);
	});

	test('with a frontend asked for, `mode: electric` and pattern-stack wiring no frontend is emitted, so nothing syncs by default', async () => {
		const root = mkProject([note(), tag({ sync: 'electric' })], { ...ELECTRIC, target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'none' } });
		const { code, out } = await run([...NEW, '--json'], root);
		expect(code).toBe(0);
		expect(syncOf(out).feeds).toEqual(['tags']);
		expect(fs.existsSync(path.join(root, 'apps'))).toBe(false);
	});

	test('runs under pattern-stack wiring, and a project that moves to SQLite loses the file', async () => {
		const root = mkProject([note({ sync: 'electric' })], { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'none' } });
		const { code, out } = await run([...NEW, '--json'], root);
		expect(code).toBe(0);
		expect(syncOf(out).files).toEqual([sqlFile(root)]);
		expect(fs.existsSync(sqlFile(root))).toBe(true);

		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), yaml.stringify({ paths: { entities: 'entities' }, target: { database: 'sqlite', orm: 'drizzle' } }));
		const refused = await run(NEW, root);
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("this project's database is sqlite. Write 'sync: api' on note.");
		writeEntity(root, note());
		const moved = await run([...NEW, '--json'], root);
		expect(moved.code).toBe(0);
		expect(syncOf(moved.out).removed).toEqual([sqlFile(root)]);
		expect(fs.existsSync(sqlFile(root))).toBe(false);
	});

	test('junction new writes it too, and its pre-flight refuses the same way', async () => {
		const root = mkProject([note({ sync: 'electric' }), tag()]);
		expect((await run(NEW, root)).code).toBe(0);
		fs.mkdirSync(path.join(root, 'junctions'));
		fs.writeFileSync(path.join(root, 'junctions', 'note_tag.yaml'), 'pattern: Junction\nbetween: [note, tag]\n');
		// The entity YAML moves on after `entity new`: the parents are re-rendered from it, and so is the file.
		writeEntity(root, tag({ sync: 'electric' }));
		const { code, out } = await run(['junction', 'new', '--all', '--force', '--json'], root);
		expect(code).toBe(0);
		expect(syncOf(out)).toEqual({ feeds: ['notes', 'tags', 'note_tags'], files: [sqlFile(root), ...routeFiles(root)], removed: [], warnings: [] });
		expect(given(root).gives).toContain('ALTER TABLE "tags" REPLICA IDENTITY FULL;');
		expect(given(root).takes).toBe('');

		writeEntity(root, PERSONAL);
		const refused = await run(['junction', 'new', '--all', '--force'], root);
		expect(refused.code).toBe(1);
		expect(refused.out).toContain("Write 'sync: api' on note.");
	});
});
