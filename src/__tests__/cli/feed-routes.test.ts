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
import { TENANT_LEVEL } from '../../../runtime/access/names.js';
import { BaseRepository } from '../../../runtime/base-classes/base-repository.js';
import { errorBody } from '../../../runtime/errors.js';
import { loadSettings } from '../../../runtime/settings.js';
import { openFeed, type Feeds } from '../../../runtime/sync/open-feed.js';
import { TARGET_HTTPS } from '../../targets/apps.js';
import { SYNC_LAYERS, syncHttp, type SyncLayer } from '../../targets/sync.js';
import { envExampleContent } from '../../emitters/settings/emit-settings.js';
import { SYNC_RENDERERS } from '../../emitters/sync/routes.js';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { grantEverything } from '../../../test/_grant-everything';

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
	grantEverything(root);
	const run = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), noun, 'new', '--all', '--cwd', root], { cwd: REPO, encoding: 'utf8' });
	if (run.status !== 0) throw new Error(`${noun} new failed:\n${run.stdout}${run.stderr}`);
	return run.stdout + run.stderr;
}
const has = (root: string, file: string) => fs.existsSync(path.join(root, 'src', file));
const read = (root: string, file: string) => fs.readFileSync(path.join(root, 'src', file), 'utf8');
const context = (root: string) => loadContext({ cwd: root, skipDetection: true });

describe('SYNC_LAYERS', () => {
	test('has a row for every http value, and a renderer for every layer', () => {
		expect(Object.keys(SYNC_LAYERS).sort()).toEqual([...TARGET_HTTPS].sort());
		const layers = Object.entries(SYNC_LAYERS).filter((row): row is [string, SyncLayer & object] => row[1] !== null);
		expect(Object.keys(SYNC_RENDERERS).sort()).toEqual(layers.map(([http]) => http).sort());
		expect(syncHttp({})).toBe('nest');
		expect(syncHttp(HONO.target)).toBe('hono');
		expect(syncHttp(NO_HTTP.target)).toBeNull();
	});
});

describe('what a project that syncs is generated', () => {
	test('Nest: the feeds, their module in the barrel, and the runtime, with nothing to install', () => {
		const root = project([note({ sync: { mode: 'electric', load: 'on_demand' } }), tag(), { ...tag(), entity: { name: 'secret', plural: 'secrets' }, api: false }]);
		expect(generate(root)).not.toContain('bun add');
		const feeds = read(root, 'generated/sync/feeds.ts');
		expect([...feeds.matchAll(/^ {2}(\w+): \{$/gm)].map(([, id]) => id)).toEqual(['notes']);
		expect(feeds).toContain("columns: ['id', 'title'],");
		expect(feeds).toContain("load: 'on_demand',");
		expect(feeds).toContain("permissions: ['note.read'],");
		expect(read(root, 'generated/sync/sync.module.ts')).toContain('FeedsModule.forRoot({ feeds: FEEDS, settings: () => loadSettings(SETTINGS) })');
		expect(read(root, 'generated/sync/sync.module.ts')).toContain("  http: {\n    /** The pages on other origins that may read this app's live feeds");
		expect(read(root, 'generated/modules.ts')).toMatch(/NotesModule,\n\tSecretsModule,\n\tTagsModule,\n\tSyncModule,\n\] as const;/);
		for (const file of ['sync/gateway.ts', 'sync/nest.ts']) expect(has(root, `shared/${file}`)).toBe(true);
		expect(has(root, 'shared/sync/hono.ts')).toBe(false);
	});

	test('Hono: the feeds, and createApp mounts their route behind the step and before the body limit', () => {
		const root = project([note({ sync: 'electric' }, { api: true })], HONO);
		generate(root);
		expect(has(root, 'generated/sync/feeds.ts')).toBe(true);
		expect(has(root, 'generated/sync/sync.module.ts')).toBe(false);
		const http = read(root, 'generated/http.ts');
		const at = (text: string) => {
			expect(http).toContain(text);
			return http.indexOf(text);
		};
		const order = ['const step =', "http.route(prefix, feedRoutes({ feeds: FEEDS, settings: app.system('settings').sync, stopping: options.stopping }, step));", 'useNestBodyLimit(http);', 'useNestFallbacks(http);'].map(at);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		// Mounted once, and no name the file doesn't declare.
		expect(http.match(/feedRoutes\(/g)).toHaveLength(1);
		expect(http).not.toMatch(/\bfeeds\./);
		// Its routes and its feeds each need somebody signed in.
		expect(http).toMatch(/assertSignIn\(options\?\.requester, \{ routed: \['[^\]]+\], feeds: globalThis\.Object\.keys\(FEEDS\) \}\);/);
		expect(read(root, 'generated/settings.ts')).toContain("origins: { env: 'HTTP_ORIGINS', secret: false, optional: true, format: 'origins' },");
	});

	/** A live entity with custom fields in a folder of its context, a live one without, and one with them that is not live. */
	const withCustomFields = (): Doc[] => {
		const scoped = (name: string, sync: string, extra: Doc = {}): Doc => ({
			entity: { name, plural: `${name}s`, sync }, tenant_scoped: true, behaviors: ['timestamps'],
			...extra, fields: { tenant_id: { type: 'uuid', required: true }, label: { type: 'string', required: true } },
		});
		return [
			scoped('field_definition', 'api', { behaviors: ['timestamps', 'soft_delete'], defines_custom_fields: { options: 'field_option' } }),
			scoped('field_option', 'api', { relationships: { field: { type: 'part_of', target: 'field_definition', foreign_key: 'field_id', inverse: 'options', match: ['type'] } } }),
			{ ...scoped('gift_card', 'electric', { custom_fields: true }), entity: { name: 'gift_card', plural: 'gift_cards', sync: 'electric', context: 'shop' } },
			scoped('supplier', 'api', { custom_fields: true }),
			scoped('note', 'electric'),
		];
	};
	const TENANT = { tenancy: { column: 'tenant_id' } };

	test("custom fields: the list names what reads a live entity's, and the route is handed the database", () => {
		const root = project(withCustomFields(), { ...HONO, ...TENANT });
		generate(root);
		const feeds = read(root, 'generated/sync/feeds.ts');
		expect(feeds).toContain("import { GiftCardFields } from '../../modules/shop/gift-cards/gift-card.field-values';\n");
		expect(has(root, 'modules/shop/gift-cards/gift-card.field-values.ts')).toBe(true);
		expect(feeds).toContain("    permissions: ['gift_card.read'],\n    fields: GiftCardFields,\n  },");
		expect(feeds.match(/fields:/g)).toHaveLength(1);
		expect(read(root, 'generated/http.ts')).toContain("feedRoutes({ feeds: FEEDS, settings: app.system('settings').sync, db: app.system('database').db, stopping: options.stopping }, step)");
		expect(has(root, 'shared/sync/feed-fields.ts')).toBe(true);

		// Nest's module looks for them in the list itself.
		configure(root, TENANT);
		generate(root);
		expect(read(root, 'generated/sync/feeds.ts')).toBe(feeds);
		expect(read(root, 'generated/sync/sync.module.ts')).toContain('FeedsModule.forRoot({ feeds: FEEDS, settings: () => loadSettings(SETTINGS) })');
	});

	test('custom fields only where nothing is live: the list and the route are those of a project without any', () => {
		const [definition, option, , supplier, live] = withCustomFields();
		const texts = [[definition!, option!, supplier!, live!], [live!]].map((entities) => {
			const root = project(entities, { ...HONO, ...TENANT });
			generate(root);
			expect(read(root, 'generated/http.ts')).toContain("feedRoutes({ feeds: FEEDS, settings: app.system('settings').sync, stopping: options.stopping }, step)");
			return read(root, 'generated/sync/feeds.ts');
		});
		expect(texts[0]).toBe(texts[1]!);
	});

	test('nothing to serve them with, or nothing that syncs: none of it', async () => {
		for (const root of [project([note({ sync: 'electric' })], NO_HTTP), project([note()], HONO), project([note()])]) {
			generate(root);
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
	// Each list of parts some entity's create answers with (PART-4).
	const listed: string[] = [];
	for (const feed of entities) {
		const kebab = (name: string) => name.replaceAll('_', '-');
		const module = (await import(path.join(root, `src/modules/${kebab(feed.id)}/dto/${kebab(feed.entity)}-output.dto.ts`))) as Record<string, { shape: object }>;
		// `<Entity>CreatedSchema` is what a create answers with (PART-4): the row and its parts, which no feed carries.
		const created = `${feed.entity.replace(/(^|_)(\w)/g, (_, __, c: string) => c.toUpperCase())}CreatedSchema`;
		const schemas = Object.keys(module).filter((name) => name.endsWith('Schema') && name !== created);
		const fieldsOf = (own: boolean) => schemas.filter((name) => own === name.includes('Own')).flatMap((name) => Object.keys(module[name]!.shape));
		const [own, flat] = [fieldsOf(true), fieldsOf(false)];
		const streamed = feed.columns.map(camel);
		const lists = Object.keys(module[created]?.shape ?? {}).filter((name) => !flat.includes(name));
		listed.push(...lists);
		expect([feed.id, streamed.filter((name) => lists.includes(name))]).toEqual([feed.id, []]);
		expect([feed.id, streamed.filter((name) => !flat.includes(name))]).toEqual([feed.id, []]);
		// `fields` is no column: the server puts an entity's custom fields into its feed's rows.
		expect([feed.id, (own.length > 0 ? own : flat).filter((name) => name !== 'fields' && !streamed.includes(name))]).toEqual([feed.id, []]);
	}
	const columnsOf = (id: string) => sync.feeds.find((f) => f.id === id)?.columns;
	// What makes the tests able to fail: an entity whose create answers with parts, and a table with more columns than its feed.
	expect(listed.length).toBeGreaterThan(0);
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
	/** As somebody who holds these permissions, for every row, and no other. */
	const open = (id: string, ...held: string[]) =>
		openFeed({ feeds: FEEDS, id, requester: { userId: 'ada', grants: new Map(held.map((p) => [p, new Set([TENANT_LEVEL])])) }, now: new Date() }).table;
	const refusalOf = (...held: string[]) => {
		try {
			return open('note_tags', ...held);
		} catch (error) {
			return errorBody(error);
		}
	};
	expect(open('labels', 'label.read')).toBe('"labels"');
	if (live) {
		// Either end's read is enough, as it is for the link's own service. Neither end's is a refusal that names both.
		for (const end of ['note.read', 'tag.read']) expect([end, open('note_tags', end)]).toEqual([end, '"note_tags"']);
		for (const held of [[], ['label.read'], ['note.update', 'tag.update']]) {
			expect(refusalOf(...held)).toMatchObject({ statusCode: 403, code: 'not_granted', permissions: ['note.read', 'tag.read'] });
		}
	} else expect(() => open('note_tags', 'note.read', 'tag.read')).toThrow('there is no such feed');
	expect(read(root, 'generated/sync/electric.sql').includes('ALTER TABLE "note_tags"')).toBe(live);
	expect(read(root, 'modules/note-tags/note-tag.repository.ts').includes('this.claimFeedScope();')).toBe(live);
});

test('the settings: two required, one that says Electric has no secret, and the pages on other origins', async () => {
	const settings = projectSettings(await context(project([note({ sync: 'electric' })]))).filter((s) => s.group === 'sync' || s.group === 'http');
	const statusWith = (env: Record<string, string>) => Object.fromEntries(settingRows(settings, (s) => env[s.env]).map((r) => [r.env, r.status]));
	expect(statusWith({})).toEqual({ ELECTRIC_URL: 'missing', ELECTRIC_SECRET: 'missing', ELECTRIC_INSECURE: 'unset', HTTP_ORIGINS: 'unset' });
	expect(statusWith({ ELECTRIC_URL: 'http://localhost:3000', ELECTRIC_SECRET: 's', HTTP_ORIGINS: '*' })).toEqual({
		ELECTRIC_URL: 'set',
		ELECTRIC_SECRET: 'set',
		ELECTRIC_INSECURE: 'unset',
		HTTP_ORIGINS: 'invalid',
	});
	expect(statusWith({ HTTP_ORIGINS: 'https://app.example.com' })['HTTP_ORIGINS']).toBe('set');
	// An address with a password in it is refused, by the check and at start-up, and neither shows it.
	const address = 'http://me:hunter2@electric.internal';
	const [row] = settingRows(settings, (s) => (s.env === 'ELECTRIC_URL' ? address : undefined));
	expect(row).toMatchObject({ env: 'ELECTRIC_URL', status: 'invalid', problem: 'expected an address with no user or password in it' });
	expect(JSON.stringify(row)).not.toContain('hunter2');
	const spec = { sync: Object.fromEntries(settings.map(({ key, env, secret, format }) => [key, { env, secret, format }])) };
	expect(() => loadSettings(spec, (s) => (s.env === 'ELECTRIC_URL' ? address : 'x'.repeat(32)))).toThrow(/ELECTRIC_URL[^]*no user or password in it(?![^]*hunter2)/);
});

test('an app goes without Electric\'s secret only when it says so: the check and the start refuse the same, and `.env.example` says it', async () => {
	const settings = projectSettings(await context(project([note({ sync: 'electric' })]))).filter((s) => s.group === 'sync');
	const spec = { sync: Object.fromEntries(settings.map(({ key, env, secret, optional, format }) => [key, { env, secret, format, ...(optional ? { optional } : {}) }])) };
	const under = (own: Record<string, string>) => {
		const env: Record<string, string> = { ELECTRIC_URL: 'http://localhost:3000', ...own };
		const row = settingRows(settings, (s) => env[s.env]).find((r) => r.env === 'ELECTRIC_SECRET')!;
		let started = 'starts';
		try {
			loadSettings(spec, (s) => env[s.env]);
		} catch (error) {
			started = (error as Error).message;
		}
		// Whatever the check says of it, the start says too.
		expect(started.includes(row.problem ?? 'starts')).toBe(true);
		expect(started).not.toContain('electric-own');
		return [row.status, /ELECTRIC_INSECURE=true/.test(started) ? 'refused' : started];
	};
	expect(under({})).toEqual(['missing', 'refused']);
	expect(under({ ELECTRIC_INSECURE: 'false' })).toEqual(['missing', 'refused']);
	expect(under({ ELECTRIC_SECRET: '  ' })).toEqual(['invalid', 'refused']);
	// Written into the wrong one: refused, and not shown.
	expect(under({ ELECTRIC_INSECURE: 'electric-own' })).toEqual(['missing', 'refused']);
	expect(under({ ELECTRIC_SECRET: 'electric-own' })).toEqual(['set', 'starts']);
	expect(under({ ELECTRIC_SECRET: 'electric-own', ELECTRIC_INSECURE: 'false' })).toEqual(['set', 'starts']);
	expect(under({ ELECTRIC_INSECURE: 'true' })).toEqual(['unset', 'starts']);
	expect(under({ ELECTRIC_SECRET: 'electric-own', ELECTRIC_INSECURE: 'true' })).toEqual(['invalid', 'refused']);

	const example = envExampleContent(settings);
	expect(example).toMatch(/# sync\.electricSecret \(secret, needed unless ELECTRIC_INSECURE=true\): .+\nELECTRIC_SECRET=\n/);
	expect(example).toMatch(/# sync\.electricInsecure \(secret, optional\): true: Electric runs with no secret\. .+\n# ELECTRIC_INSECURE=\n/);
});
