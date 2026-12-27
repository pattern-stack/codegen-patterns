/**
 * What a project gets to serve its feeds with (SYNC-2), through the real command on small projects: the feeds as data, the
 * routes of its HTTP target, the settings, the vendored runtime. What they do is `runtime/sync/`'s tests and
 * `test/integration/feeds.integration.test.ts`.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';

import { syncVendoredRuntime } from '../../cli/commands/project-update.js';
import { loadContext } from '../../cli/shared/context.js';
import { projectSettings, settingRows } from '../../cli/shared/project-settings.js';
import { projectSync } from '../../cli/shared/project-sync.js';
import { BaseRepository } from '../../../runtime/base-classes/base-repository.js';
import { loadSettings } from '../../../runtime/settings.js';
import { feedSigner } from '../../../runtime/sync/feed-token.js';
import { mintFeeds, type Feeds } from '../../../runtime/sync/tokens.js';
import { TARGET_HTTPS } from '../../targets/apps.js';
import { SYNC_LAYERS, syncHttp, type SyncLayer } from '../../targets/sync.js';
import { SYNC_RENDERERS } from '../../emitters/sync/routes.js';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(180_000);

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

type Doc = Record<string, unknown>;
const HONO = { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } };
const NO_HTTP = { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'none' } };
const note = (block: Doc = {}, extra: Doc = {}): Doc => ({ entity: { name: 'note', plural: 'notes', ...block }, fields: { title: { type: 'string', required: true } }, ...extra });
const tag = (block: Doc = {}, extra: Doc = {}): Doc => ({ entity: { name: 'tag', plural: 'tags', ...block }, fields: { label: { type: 'string', required: true } }, ...extra });

function project(entities: Doc[], config: Doc = {}): string {
	const root = fs.mkdtempSync(path.join(tmpdir(), 'feed-routes-'));
	dirs.push(root);
	configure(root, config);
	fs.mkdirSync(path.join(root, 'entities'));
	for (const doc of entities) entity(root, doc);
	return root;
}
const configure = (root: string, config: Doc) =>
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), yaml.stringify({ paths: { entities: 'entities', backend_src: 'src' }, runtime: 'vendored', ...config }));
const entity = (root: string, doc: Doc) => fs.writeFileSync(path.join(root, 'entities', `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));

function generate(root: string, noun: 'entity' | 'junction' = 'entity'): string {
	const run = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), noun, 'new', '--all', '--cwd', root], { cwd: REPO, encoding: 'utf8' });
	if (run.status !== 0) throw new Error(`${noun} new failed:\n${run.stdout}${run.stderr}`);
	return run.stdout + run.stderr;
}
const has = (root: string, file: string) => fs.existsSync(path.join(root, 'src', file));
const read = (root: string, file: string) => fs.readFileSync(path.join(root, 'src', file), 'utf8');
const context = (root: string) => loadContext({ cwd: root, skipDetection: true });

describe('SYNC_LAYERS', () => {
	test('has a row for every http value, a renderer for every layer, and the version this package takes', () => {
		expect(Object.keys(SYNC_LAYERS).sort()).toEqual([...TARGET_HTTPS].sort());
		const layers = Object.entries(SYNC_LAYERS).filter((row): row is [string, SyncLayer & object] => row[1] !== null);
		expect(Object.keys(SYNC_RENDERERS).sort()).toEqual(layers.map(([http]) => http).sort());
		const { peerDependencies } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { peerDependencies: Record<string, string> };
		for (const [, layer] of layers) for (const [name, range] of Object.entries(layer.packages)) expect([name, peerDependencies[name]]).toEqual([name, range]);
		expect(syncHttp({})).toBe('nest');
		expect(syncHttp(HONO.target)).toBe('hono');
		expect(syncHttp(NO_HTTP.target)).toBeNull();
	});
});

describe('what a project that syncs is generated', () => {
	test('Nest: the feeds, their module in the barrel, and the runtime, with what to install said once', () => {
		const root = project([note({ sync: { mode: 'electric', load: 'on_demand' } }), tag(), { ...tag(), entity: { name: 'secret', plural: 'secrets' }, api: false }]);
		const out = generate(root);
		expect(out.match(/bun add jose@\^6\.2\.3/g)).toHaveLength(1);
		const feeds = read(root, 'generated/sync/feeds.ts');
		expect([...feeds.matchAll(/^ {2}(\w+): \{$/gm)].map(([, id]) => id)).toEqual(['notes']);
		expect(feeds).toContain("columns: ['id', 'title'],");
		expect(feeds).toContain("load: 'on_demand',");
		expect(feeds).toContain("permissions: ['note.read'],");
		expect(read(root, 'generated/sync/sync.module.ts')).toContain('FeedsModule.forRoot({ feeds: FEEDS, settings: () => loadSettings(SETTINGS).sync })');
		expect(read(root, 'generated/modules.ts')).toMatch(/NotesModule,\n\tSecretsModule,\n\tTagsModule,\n\tSyncModule,\n\] as const;/);
		for (const file of ['sync/gateway.ts', 'sync/nest.ts']) expect(has(root, `shared/${file}`)).toBe(true);
		expect(has(root, 'shared/sync/hono.ts')).toBe(false);
	});

	test('Hono: the feeds, and createApp mounts the gateway before the body limit and the tokens behind the step', () => {
		const root = project([note({ sync: 'electric' }, { api: true })], HONO);
		generate(root);
		expect(has(root, 'generated/sync/feeds.ts')).toBe(true);
		expect(has(root, 'generated/sync/sync.module.ts')).toBe(false);
		const http = read(root, 'generated/http.ts');
		const at = (text: string) => {
			expect(http).toContain(text);
			return http.indexOf(text);
		};
		const order = ["http.route('/', feeds.gateway);", 'useNestBodyLimit(http);', 'const step =', 'http.route(prefix, feeds.tokens(step));', 'useNestFallbacks(http);'].map(at);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		// An open entity asks nothing of the requester; its feed does.
		expect(http).toContain('noRequesterStep([], globalThis.Object.keys(FEEDS))');
		expect(read(root, 'generated/settings.ts')).toContain("tokenSecret: { env: 'SYNC_TOKEN_SECRET', secret: true, format: 'signing-secret' },");
	});

	test('nothing to serve them with, or nothing that syncs: none of it', async () => {
		for (const root of [project([note({ sync: 'electric' })], NO_HTTP), project([note()], HONO), project([note()])]) {
			const out = generate(root);
			expect(out).not.toContain('jose');
			for (const file of ['generated/sync/feeds.ts', 'generated/sync/sync.module.ts', 'shared/sync/gateway.ts']) expect([file, has(root, file)]).toEqual([file, false]);
			expect(projectSettings(await context(root)).filter((s) => s.group === 'sync')).toEqual([]);
		}
	});

	test("another target's routes go when the target changes, and all of them when nothing syncs", () => {
		const root = project([note({ sync: 'electric' })]);
		generate(root);
		configure(root, HONO);
		generate(root);
		expect(has(root, 'generated/sync/sync.module.ts')).toBe(false);
		expect(has(root, 'generated/sync/feeds.ts')).toBe(true);
		entity(root, note());
		generate(root);
		expect(has(root, 'generated/sync/feeds.ts')).toBe(false);
		expect(read(root, 'generated/http.ts')).not.toContain('feeds');
	});

	test('project update keeps the runtime while an entity syncs, and takes it back when none does', async () => {
		const root = project([note({ sync: 'electric' })]);
		const actionOf = async (file: string) => syncVendoredRuntime(await context(root), true).find((c) => c.path === `src/shared/${file}`)?.action;
		expect(await actionOf('sync/gateway.ts')).toBe('created');
		entity(root, note());
		expect(await actionOf('sync/gateway.ts')).toBe('removed');
		// What every project has stays: the settings loader, and the rules it reads.
		for (const file of ['settings.ts', 'sync/setting-checks.ts']) expect([file, await actionOf(file)]).toEqual([file, 'unchanged']);
	});
});

/**
 * An app may narrow every read of a repository by overriding `scopeAndOn`, which no feed can see. The generated classes,
 * loaded, over a client that answers nothing: this is about construction.
 */
test('a repository whose entity or link syncs refuses an override of what decides its rows, naming it; any other takes it', async () => {
	fs.mkdirSync(path.join(REPO, 'test/tmp'), { recursive: true });
	const root = fs.mkdtempSync(path.join(REPO, 'test/tmp/feed-scope-'));
	dirs.push(root);
	fs.mkdirSync(path.join(root, 'entities'));
	// `note` syncs by the project's default, `memo` says so itself, `tag` says it doesn't.
	configure(root, { generate: { frontend: true }, frontend: { sync: { mode: 'electric' } } });
	// A link has no `sync:` of its own: note_memo has a feed, and note_secret has none, because a secret has no way in.
	for (const doc of [note(), { ...note({ sync: 'electric' }), entity: { name: 'memo', plural: 'memos', sync: 'electric' } }, tag({ sync: 'api' }), { ...tag(), entity: { name: 'secret', plural: 'secrets' }, api: false }]) entity(root, doc);
	fs.mkdirSync(path.join(root, 'junctions'));
	for (const between of [['note', 'memo'], ['note', 'secret']]) fs.writeFileSync(path.join(root, 'junctions', `${between.join('_')}.yaml`), yaml.stringify({ pattern: 'Junction', between }));
	generate(root);
	generate(root, 'junction');
	expect(read(root, 'generated/sync/feeds.ts')).toContain("  note_memos: {\n    id: 'note_memos',\n    scope: SCOPES.noteMemos,\n    columns: ['note_id', 'memo_id',");
	expect(read(root, 'generated/sync/feeds.ts')).toContain("permissions: ['note.read', 'memo.read'],");
	expect(read(root, 'generated/sync/feeds.ts')).not.toContain('note_secrets');

	type Repository = new (db: unknown) => object;
	const client = { query: { notes: {}, memos: {}, tags: {} } };
	const repository = async (name: string, plural: string, cls: string) =>
		((await import(path.join(root, `src/modules/${plural}/${name}.repository.ts`))) as Record<string, Repository>)[cls]!;
	const narrowed = (Base: Repository, member = 'scopeAndOn') => {
		class NarrowedRepository extends Base {}
		Object.defineProperty(NarrowedRepository.prototype, member, { value: () => undefined });
		return NarrowedRepository;
	};
	for (const Synced of [
		await repository('note', 'notes', 'NoteRepository'),
		await repository('memo', 'memos', 'MemoRepository'),
		await repository('note-memo', 'note-memos', 'NoteMemoRepository'),
	]) {
		expect(() => new Synced(client)).not.toThrow();
		class Wrapped extends Synced {
			findRecent() {
				return [];
			}
		}
		expect(() => new Wrapped(client)).not.toThrow();
		for (const member of ['scopeAndOn', 'scopeAnd', 'rootFilter', 'scopeConfigFor', 'baseQuery']) {
			expect(() => new (narrowed(Synced, member))(client)).toThrow(new RegExp(`^NarrowedRepository: its rows are a live feed, and NarrowedRepository\\.${member} decides`));
		}
		// As a field too, which sits on the instance and not on the class. A subclass's is set when the generated constructor
		// is done: the engine refuses it where a field is defined, and the property itself where one is assigned.
		class NarrowedByField extends Synced {
			scopeAndOn = () => undefined;
		}
		expect(() => new NarrowedByField(client)).toThrow(TypeError);
		expect(() => Object.assign(new Synced(client), { scopeAndOn: () => undefined })).toThrow(/its rows are a live feed, and a field named scopeAndOn decides/);
		// Its behaviors are the rule itself, and only ever a field: narrowed to one person's rows, the feed would give everybody's.
		const behaviorsOf = (repository: object) => (repository as { behaviors: Record<string, unknown> }).behaviors;
		const mine = { ...behaviorsOf(new Synced(client)), userTracking: true };
		class Mine extends Synced {
			behaviors = mine;
		}
		expect(() => new Mine(client)).toThrow(TypeError);
		expect(() => Object.assign(new Synced(client), { behaviors: mine })).toThrow(/its rows are a live feed, and a field named behaviors decides/);
		expect(behaviorsOf(new Synced(client)).userTracking).toBe(false);
		// A subclass of the class that narrows is told which class it was.
		class Deeper extends narrowed(Synced) {}
		expect(() => new Deeper(client)).toThrow(/^Deeper: its rows are a live feed, and NarrowedRepository\.scopeAndOn decides[^]*'sync: api'/);
	}
	// A base of the app's own, as a pattern gives one: its field is there before the generated constructor looks.
	class NarrowingBase extends BaseRepository<{ id: string }> {
		readonly table = {} as never;
		override scopeAndOn = () => undefined;
	}
	class GeneratedOnIt extends NarrowingBase {
		constructor() {
			super(client as never);
			this.claimFeedScope();
		}
	}
	expect(() => new GeneratedOnIt()).toThrow(/^GeneratedOnIt: its rows are a live feed, and a field named scopeAndOn decides/);
	for (const NotSynced of [await repository('tag', 'tags', 'TagRepository'), await repository('note-secret', 'note-secrets', 'NoteSecretRepository')]) {
		const Narrowed = narrowed(NotSynced);
		expect(() => new Narrowed(client)).not.toThrow();
		class NarrowedByField extends NotSynced {
			scopeAndOn = () => undefined;
		}
		expect(() => new NarrowedByField(client)).not.toThrow();
		expect(() => new (narrowed(NotSynced, 'baseQuery'))(client)).not.toThrow();
		class Mine extends NotSynced {
			behaviors = { userTracking: true };
		}
		expect(new Mine(client).behaviors).toEqual({ userTracking: true });
	}
});

/**
 * A feed carries what the output schema has, and nothing else: each fixture project generated, and every feed's columns held
 * to the fields of the Zod schema its entity answers with. A family's child answers flat, its base's fields beside its own,
 * and streams its own table: the kind and the tenant it carries, and its own fields.
 */
test.each(['feeds', 'sync'])("%s: a feed's columns are the output schema's fields", async (fixture) => {
	fs.mkdirSync(path.join(REPO, 'test/tmp'), { recursive: true });
	const root = fs.mkdtempSync(path.join(REPO, 'test/tmp/feed-columns-'));
	dirs.push(root);
	fs.cpSync(path.join(REPO, 'test/fixtures', fixture), root, { recursive: true });
	generate(root);

	const sync = await projectSync(await context(root));
	const entities = sync.feeds.filter((f) => f.primaryKey.join() === 'id');
	expect(entities.length).toBeGreaterThan(2);
	const camel = (name: string) => name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
	for (const feed of entities) {
		const kebab = (name: string) => name.replaceAll('_', '-');
		const module = (await import(path.join(root, `src/modules/${kebab(feed.id)}/dto/${kebab(feed.entity)}-output.dto.ts`))) as Record<string, { shape: object }>;
		const schemas = Object.keys(module).filter((name) => name.endsWith('Schema'));
		const fieldsOf = (own: boolean) => schemas.filter((name) => own === name.includes('Own')).flatMap((name) => Object.keys(module[name]!.shape));
		const [own, flat] = [fieldsOf(true), fieldsOf(false)];
		const streamed = feed.columns.map(camel);
		expect([feed.id, streamed.filter((name) => !flat.includes(name))]).toEqual([feed.id, []]);
		expect([feed.id, (own.length > 0 ? own : flat).filter((name) => !streamed.includes(name))]).toEqual([feed.id, []]);
	}
	const columnsOf = (id: string) => sync.feeds.find((f) => f.id === id)?.columns;
	// What makes the test able to fail: a table with more columns than its feed.
	if (fixture === 'feeds') {
		expect(columnsOf('notes')).toEqual(['id', 'workspace_id', 'title', 'stage', 'external_id', 'created_at', 'updated_at', 'deleted_at']);
		expect(columnsOf('topics')).toEqual(['id', 'name']);
	}
});

/** `sync: api` on an entity keeps its links out with it, and two that sync have theirs beside them (SYNC-4 § 3). */
test.each([
	['both kept out of a project that says electric', 'api', 'api', { generate: { frontend: true }, frontend: { sync: { mode: 'electric' } } }, false],
	['one of each, with no browser', 'electric', 'api', {}, false],
	['both live, in a project that says nothing', 'electric', 'electric', { generate: { frontend: true } }, true],
	['both live, in a project that says api', 'electric', 'electric', { generate: { frontend: true }, frontend: { sync: { mode: 'api' } } }, true],
])("a link's feed, its ends %s", async (_name, noteSync, tagSync, config, live) => {
	fs.mkdirSync(path.join(REPO, 'test/tmp'), { recursive: true });
	const root = fs.mkdtempSync(path.join(REPO, 'test/tmp/feed-link-'));
	dirs.push(root);
	for (const dir of ['entities', 'junctions']) fs.mkdirSync(path.join(root, dir));
	configure(root, config);
	// `label` is live whatever the others say, so the app serves feeds in every case.
	for (const doc of [note({ sync: noteSync }), tag({ sync: tagSync }), { ...tag(), entity: { name: 'label', plural: 'labels', sync: 'electric' } }]) entity(root, doc);
	fs.writeFileSync(path.join(root, 'junctions/note_tag.yaml'), yaml.stringify({ pattern: 'Junction', between: ['note', 'tag'] }));
	generate(root);
	generate(root, 'junction');

	const { FEEDS } = (await import(path.join(root, 'src/generated/sync/feeds.ts'))) as { FEEDS: Feeds };
	const { tokens, refused } = await mintFeeds({ feeds: FEEDS, ids: ['note_tags', 'labels'], requester: { userId: 'ada' }, signer: feedSigner('x'.repeat(32)), now: new Date() });
	expect(Object.keys(tokens)).toEqual(live ? ['note_tags', 'labels'] : ['labels']);
	expect(refused).toEqual(live ? {} : { note_tags: { reason: 'unknown_feed', message: 'there is no such feed' } });
	expect(read(root, 'generated/sync/electric.sql').includes('"note_tags"')).toBe(live);
	expect(read(root, 'modules/note-tags/note-tag.repository.ts').includes('this.claimFeedScope();')).toBe(live);
});

test('the settings: two required, one optional, and a secret too short to sign with is refused by the check', async () => {
	const settings = projectSettings(await context(project([note({ sync: 'electric' })]))).filter((s) => s.group === 'sync');
	const statusWith = (env: Record<string, string>) => Object.fromEntries(settingRows(settings, (s) => env[s.env]).map((r) => [r.env, r.status]));
	expect(statusWith({})).toEqual({ ELECTRIC_URL: 'missing', ELECTRIC_SECRET: 'unset', SYNC_TOKEN_SECRET: 'missing' });
	expect(statusWith({ ELECTRIC_URL: 'http://localhost:3000', ELECTRIC_SECRET: 's', SYNC_TOKEN_SECRET: 'x'.repeat(31) })).toEqual({
		ELECTRIC_URL: 'set',
		ELECTRIC_SECRET: 'set',
		SYNC_TOKEN_SECRET: 'invalid',
	});
	expect(statusWith({ SYNC_TOKEN_SECRET: 'x'.repeat(32) })['SYNC_TOKEN_SECRET']).toBe('set');
	// An address with a password in it is refused, by the check and at start-up, and neither shows it.
	const address = 'http://me:hunter2@electric.internal';
	const [row] = settingRows(settings, (s) => (s.env === 'ELECTRIC_URL' ? address : undefined));
	expect(row).toMatchObject({ env: 'ELECTRIC_URL', status: 'invalid', problem: 'expected an address with no user or password in it' });
	expect(JSON.stringify(row)).not.toContain('hunter2');
	const spec = { sync: Object.fromEntries(settings.map(({ key, env, secret, format }) => [key, { env, secret, format }])) };
	expect(() => loadSettings(spec, (s) => (s.env === 'ELECTRIC_URL' ? address : 'x'.repeat(32)))).toThrow(/ELECTRIC_URL[^]*no user or password in it(?![^]*hunter2)/);
});
