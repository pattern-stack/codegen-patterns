/**
 * `deriveProjectFeeds` (SYNC-1): which tables a feed's rule reads, and which entities cannot have a feed. A table a rule
 * reads that is left out would be left unpublished, and a feed over it would stop moving without an error anywhere; an
 * entity that should be refused and is not would leave a browser collection that never loads.
 */

import { describe, expect, it } from 'bun:test';

import { browserReads } from '../../../derived/sync/browser';
import { definePattern } from '../../../patterns/pattern-definition';
import { _unregisterLibraryPatternForTests, registerLibraryPattern } from '../../../patterns/registry';
import { EntityDefinitionSchema } from '../../../schema/entity-definition.schema';

import { baseOf, entity, kindOf, partOf, refersTo, syncOf, withFrontend, type Doc } from './_sync';

const E: Doc = { sync: 'electric' };
const SOFT: Doc = { behaviors: ['soft_delete'] };
const MINE: Doc = { behaviors: ['user_tracking'] };
const PART_OF_A: Doc = { relationships: { a: { type: 'part_of', target: 'a', foreign_key: 'a_id', inverse: 'images' } } };
const SQLITE: Doc = { target: { database: 'sqlite', orm: 'drizzle' } };
const HONO: Doc = { target: { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' } };

const reads = async (docs: Doc[], config?: Doc) => {
	const sync = await syncOf(docs, config);
	expect(sync.issues).toEqual([]);
	return Object.fromEntries(sync.feeds.map((f) => [f.id, f.readsTables]));
};
const refused = async (docs: Doc[], config?: Doc) => {
	const sync = await syncOf(docs, config);
	return { feeds: sync.feeds.map((f) => f.id), issues: sync.issues.map((i) => [i.rule, i.severity, i.name]), messages: sync.issues.map((i) => i.message) };
};

describe('the tables a rule reads', () => {
	it('are its own, for an entity that follows nothing', async () => {
		expect(await reads([entity('note', E)])).toEqual({ notes: ['notes'] });
	});

	it('are its own only, for a belongs_to: a reference is not followed', async () => {
		const task = entity('task', E, { relationships: { project: { type: 'belongs_to', target: 'project', foreign_key: 'project_id' } } });
		expect(await reads([task, entity('project', E, SOFT)])).toEqual({ projects: ['projects'], tasks: ['tasks'] });
	});

	it('take in the owner of a part, and the owner of its owner, to any depth', async () => {
		const docs = [entity('a', E, SOFT), partOf('b', 'a', E), partOf('c', 'b', E), partOf('d', 'c', E)];
		expect(await reads(docs)).toEqual({ as: ['as'], bs: ['as', 'bs'], cs: ['as', 'bs', 'cs'], ds: ['as', 'bs', 'cs', 'ds'] });
	});

	it('take in a version’s owner, and for a part of a version both; the version’s own columns are in its feed', async () => {
		const version = entity('list_version', E, {
			relationships: { list: { type: 'version_of', target: 'list', foreign_key: 'list_id', inverse: 'versions' } },
		});
		const sync = await syncOf([entity('list', E, { behaviors: ['soft_delete'] }), version, partOf('line', 'list_version', E)]);
		const feed = (table: string) => sync.feeds.find((f) => f.table === table)!;
		expect(feed('list_versions').readsTables).toEqual(['list_versions', 'lists']);
		expect(feed('lines').readsTables).toEqual(['lines', 'list_versions', 'lists']);
		const columns = feed('list_versions').columns.map((c) => (typeof c === 'string' ? c : (c as { name: string }).name));
		expect(columns).toEqual(expect.arrayContaining(['number', 'label', 'frozen_at', 'live_from', 'live_until']));
	});

	it('leave out an owner that can never put a part out of sight', async () => {
		expect(await reads([entity('a', E), partOf('b', 'a', E)])).toEqual({ as: ['as'], bs: ['bs'] });
	});

	it('take in a child’s base, and through it the base’s owner', async () => {
		const file = baseOf('file', ['image'], E, { relationships: { a: { type: 'part_of', target: 'a', foreign_key: 'a_id', inverse: 'files' } } });
		expect(await reads([entity('a', E, SOFT), file, kindOf('image', 'file', E)])).toEqual({ as: ['as'], files: ['as', 'files'], images: ['as', 'files', 'images'] });
	});

	it('take in a base’s child and that child’s owner, which can put the base row out of sight (FAM-2); a sibling’s rule does not', async () => {
		const docs = [entity('a', E, SOFT), baseOf('file', ['image', 'sound'], E), kindOf('image', 'file', E, PART_OF_A), kindOf('sound', 'file', E)];
		expect(await reads(docs)).toEqual({ as: ['as'], files: ['as', 'files', 'images'], images: ['as', 'images'], sounds: ['sounds'] });
	});

	it('take in an owner that has no feed of its own, and publish it', async () => {
		const sync = await syncOf([entity('a', { sync: 'api' }, SOFT), partOf('b', 'a', E)]);
		expect(sync.feeds.map((f) => f.id)).toEqual(['bs']);
		expect(sync.tables).toEqual(['as', 'bs']);
	});

	it('are SQL names: `table:`, `table_prefix:` and the project’s prefix, on the feed’s table and on a followed one', async () => {
		const docs = [entity('a', { ...E, table: 'legacy_a' }, SOFT), partOf('b', 'a', E), entity('c', { ...E, table_prefix: '' })];
		expect(await reads(docs, { tables: { prefix: 'app_' } })).toEqual({ as: ['legacy_a'], bs: ['app_bs', 'legacy_a'], cs: ['cs'] });
	});
});

describe('the project’s own tables that no feed reads', () => {
	const own = async (...set: Parameters<typeof syncOf>) => {
		const { tables, unreadTables } = await syncOf(...set);
		return { tables, unreadTables };
	};

	it('are its entities’, by SQL name, and not one that a feed only follows', async () => {
		const set = [entity('a', {}, SOFT), partOf('image', 'a', E), entity('note', { table: 'old_notes' }), entity('tag', { table_prefix: '' })];
		expect(await own(set, { tables: { prefix: 'app_' } })).toEqual({ tables: ['app_as', 'app_images'], unreadTables: ['old_notes', 'tags'] });
	});

	it('are its junctions’, and a link’s that has taken over a table with another name (PART-3)', async () => {
		const parent = entity('tag_parent', { table: 'tag_tree' }, {
			fields: {},
			relationships: {
				from_tag: { type: 'belongs_to', target: 'tag', foreign_key: 'from_tag_id' },
				to_tag: { type: 'belongs_to', target: 'tag', foreign_key: 'to_tag_id' },
			},
			unique_indexes: [{ fields: ['from_tag_id', 'to_tag_id'], natural_key: true }],
		});
		const set = [entity('note', E), entity('tag'), parent];
		expect(await own(set, { tables: { prefix: 'app_' } }, [['note', 'tag']])).toEqual({
			tables: ['app_notes'],
			unreadTables: ['app_note_tags', 'app_tags', 'tag_tree'],
		});
		// The junction is a feed once both its ends are.
		expect((await own([entity('note', E), entity('tag', E)], {}, [['note', 'tag']])).unreadTables).toEqual([]);
	});
});

describe('a feed’s facts', () => {
	it('name the tenant column the entity is scoped on: the project’s, its own, or its base’s for a child', async () => {
		const org = { organization_id: { type: 'uuid', required: true } };
		const sync = await syncOf(
			[
				entity('plain', E),
				entity('scoped', E, { tenant_scoped: true }),
				entity('own', E, { tenant_scoped: { column: 'team_id' } }),
				baseOf('file', ['image'], E, { tenant_scoped: true, fields: { ...org, kind: { type: 'enum', choices: ['image'], required: true } } }),
				kindOf('image', 'file', E),
			],
			{ tenancy: { column: 'organization_id' } },
		);
		expect(Object.fromEntries(sync.feeds.map((f) => [f.id, f.tenantColumn]))).toEqual({
			plains: null,
			scopeds: 'organization_id',
			owns: 'team_id',
			files: 'organization_id',
			images: 'organization_id',
		});
		// A child's columns include the ones it carries from its base.
		expect(sync.feeds.find((f) => f.id === 'images')!.columns).toEqual(['id', 'kind', 'organization_id', 'name']);
	});

	it('name the `id` of the tenant itself, which its rule filters on (TEN-2)', async () => {
		const task = entity('task', E, { tenant_scoped: true, relationships: { household: { type: 'belongs_to', target: 'household', foreign_key: 'household_id' } } });
		const { feeds, issues } = await syncOf([entity('household', E), task], { tenancy: { column: 'household_id' } });
		expect(issues).toEqual([]);
		expect(Object.fromEntries(feeds.map((f) => [f.id, f.tenantColumn]))).toEqual({ households: 'id', tasks: 'household_id' });
	});

	it('leave out the tenant column codegen adds, on a child as on its base, though the rule reads it', async () => {
		const sync = await syncOf([baseOf('file', ['image'], E, { tenant_scoped: true }), kindOf('image', 'file', E)]);
		expect(Object.fromEntries(sync.feeds.map((f) => [f.id, [f.tenantColumn, f.columns]]))).toEqual({
			files: ['tenant_id', ['id', 'kind']],
			images: ['tenant_id', ['id', 'kind', 'name']],
		});
	});

	it('carry the permission its service asks for reading it: a part’s is its owner’s, unless the owner’s read leaves it out and it names its own', async () => {
		const sync = await syncOf([entity('a', E), partOf('b', 'a', E), partOf('c', 'b', E), partOf('d', 'a', E, { insert_only: true, permissions: ['read'] })]);
		expect(Object.fromEntries(sync.feeds.map((f) => [f.id, f.readPermissions]))).toEqual({ as: ['a.read'], bs: ['a.read'], cs: ['a.read'], ds: ['d.read'] });
	});
});

describe('an entity that cannot have a feed', () => {
	it('`api: false` with its own `sync: electric` contradicts itself', async () => {
		for (const api of [false, { enabled: false }]) {
			const { feeds, issues, messages } = await refused([entity('secret', E, { api }), entity('note', E)]);
			expect(feeds).toEqual(['notes']);
			expect(issues).toEqual([['no_network', 'error', 'secret']]);
			expect(messages[0]).toEndWith("Write 'sync: api' on secret.");
		}
	});

	it('`api: false` under the project’s default has no feed, and is no error', async () => {
		expect(await refused([entity('secret', {}, { api: false }), entity('note')], withFrontend())).toMatchObject({ feeds: ['notes'], issues: [] });
	});

	it('`user_tracking` is refused, declared or by default, saying to write `sync: api`', async () => {
		const declared = await refused([entity('view', E, MINE)]);
		expect(declared).toMatchObject({ feeds: [], issues: [['user_rows', 'error', 'view']] });
		expect(declared.messages[0]).toEndWith("yet. Write 'sync: api' on view.");
		const byDefault = await refused([entity('view', {}, MINE)], withFrontend());
		expect(byDefault).toMatchObject({ feeds: [], issues: [['user_rows', 'error', 'view']] });
		expect(byDefault.messages[0]).toEndWith("It syncs because frontend.sync.mode is electric. Write 'sync: api' on view.");
		expect(await refused([entity('view', { sync: 'api' }, MINE)], withFrontend())).toMatchObject({ feeds: [], issues: [] });
	});

	it('`user_tracking` anywhere in what it follows is refused, naming the row that is one person’s', async () => {
		const owner = await refused([entity('a', { sync: 'api' }, MINE), partOf('b', 'a', { sync: 'api' }), partOf('c', 'b', E)]);
		expect(owner.issues).toEqual([['user_rows', 'error', 'c']]);
		expect(owner.messages[0]).toContain('it is seen by whoever sees its a');
		const version = entity('v', E, { relationships: { a: { type: 'version_of', target: 'a', foreign_key: 'a_id', inverse: 'versions' } } });
		expect((await refused([entity('a', { sync: 'api' }, MINE), version])).issues).toEqual([['user_rows', 'error', 'v']]);
		// A link is an entity (PART-3): one user's own is no feed, though both its ends are.
		const ends = { note: { type: 'belongs_to', target: 'note', foreign_key: 'note_id' }, tag: { type: 'belongs_to', target: 'tag', foreign_key: 'tag_id' } };
		const link = entity('note_tag', E, { ...MINE, relationships: ends, unique_indexes: [{ fields: ['note_id', 'tag_id'], natural_key: true }] });
		const linked = await refused([entity('note', E), entity('tag', E), link]);
		expect([linked.feeds, linked.issues]).toEqual([['notes', 'tags'], [['user_rows', 'error', 'note_tag']]]);
		const family = await refused([baseOf('file', ['image'], E, MINE), kindOf('image', 'file', E)]);
		expect(family.issues).toEqual([
			['user_rows', 'error', 'file'],
			['user_rows', 'error', 'image'],
		]);
		// FAM-2: a base row is seen by whoever sees its kind's owner. The other kind could have a feed; the family shares one mode.
		const kind = await refused([entity('a', { sync: 'api' }, MINE), baseOf('file', ['image', 'sound'], E), kindOf('image', 'file', E, PART_OF_A), kindOf('sound', 'file', E)]);
		expect(kind.issues).toEqual(family.issues);
		expect(kind.messages[0]).toEndWith("Write 'sync: api' on file, image and sound. They change together: a base and its kinds sync the same way.");
	});

	it('one that says `sync: electric` on a database Electric cannot follow is refused; by default nothing syncs there, for it has no frontend', async () => {
		const { feeds, issues, messages } = await refused([entity('note', E)], SQLITE);
		expect(feeds).toEqual([]);
		expect(issues).toEqual([['database', 'error', 'note']]);
		expect(messages[0]).toBe("Electric reads Postgres, and this project's database is sqlite. Write 'sync: api' on note.");
		expect(await refused([entity('note')], { ...SQLITE, ...withFrontend() })).toMatchObject({ feeds: [], issues: [] });
	});

	it('is told everything that stops it at once', async () => {
		expect((await refused([entity('view', E, { ...MINE, api: false })])).issues).toEqual([
			['no_network', 'error', 'view'],
			['user_rows', 'error', 'view'],
		]);
	});
});

describe('what has to change with it', () => {
	/** The entities a refusal's message says to write `sync: api` on. */
	const told = async (docs: Doc[], config?: Doc, junctions?: [string, string][]) => {
		const { issues } = await syncOf(docs, config, junctions);
		return Object.fromEntries(issues.filter((i) => i.severity === 'error').map((i) => [i.name, /Write 'sync: api' on ([^.]+)\./.exec(i.message)![1]]));
	};

	it('is its family and nothing that refers to it, with a frontend or without', async () => {
		const docs = [baseOf('file', ['image', 'scan'], E), kindOf('image', 'file', E), kindOf('scan', 'file', E), refersTo('task', 'image', E), entity('view', E, MINE), refersTo('pin', 'view', E)];
		const personal = [baseOf('file', ['image'], E, MINE), kindOf('image', 'file', E), refersTo('task', 'image', E)];
		for (const config of [undefined, withFrontend()]) {
			expect(await told(docs, config)).toEqual({ view: 'view' });
			expect(await told(personal, config)).toEqual({ file: 'file and image', image: 'image and file' });
		}
	});
});

describe('a junction', () => {
	const link = async (docs: Doc[], config: Doc = withFrontend()) => {
		const sync = await syncOf(docs, config, [['note', 'tag']]);
		return { sync, feed: sync.feeds.find((f) => f.entity === 'note_tag') };
	};

	it('has a feed when the project’s mode is electric: its own columns, its two keys, and either end’s read', async () => {
		const { sync, feed } = await link([entity('note'), entity('tag')]);
		expect(sync.issues).toEqual([]);
		expect(feed).toEqual({
			id: 'note_tags',
			entity: 'note_tag',
			schemaExport: 'noteTags',
			table: 'note_tags',
			load: 'whole',
			declared: false,
			primaryKey: ['note_id', 'tag_id'],
			columns: ['note_id', 'tag_id', 'is_primary', 'started_at', 'ended_at', 'sourced_from', 'confidence', 'matched_at', 'created_at', 'updated_at'],
			tenantColumn: null,
			readsTables: ['note_tags'],
			readPermissions: ['note.read', 'tag.read'],
		});
	});

	it('has one exactly when both the entities it joins do, whatever the project says and whether it has a browser or not', async () => {
		const API = { sync: 'api' };
		const SAYS_NOTHING = { generate: { frontend: true } };
		const feedsOf = async (note: Doc, tag: Doc, config: Doc) => {
			const { sync } = await link([entity('note', note), entity('tag', tag)], config);
			return { feeds: sync.feeds.map((f) => f.id), said: sync.issues.map((i) => i.rule), tables: sync.tables };
		};
		const both = { feeds: ['notes', 'tags', 'note_tags'], said: [], tables: ['note_tags', 'notes', 'tags'] };
		for (const config of [{}, SAYS_NOTHING, withFrontend('api'), withFrontend('electric'), HONO]) {
			expect(await feedsOf(E, E, config)).toEqual(both);
			// Kept out, both, and nothing is wrong: `sync: api` on an entity keeps its links out with it.
			expect(await feedsOf(API, API, config)).toEqual({ feeds: [], said: [], tables: [] });
		}
		expect(await feedsOf({}, {}, withFrontend('electric'))).toEqual(both);
		expect(await feedsOf({}, {}, SAYS_NOTHING)).toEqual({ feeds: [], said: [], tables: [] });
		// One of each: the link is named, with a browser or without.
		for (const config of [{}, HONO, SAYS_NOTHING]) expect(await feedsOf(E, API, config)).toEqual({ feeds: ['notes'], said: ['junction_rows'], tables: ['notes'] });
	});

	it('is asked for by the project when one of its ends is, and by the YAML when both say so', async () => {
		expect((await link([entity('note', E), entity('tag')])).feed!.declared).toBe(false);
		expect((await link([entity('note', E), entity('tag', E)])).feed!.declared).toBe(true);
	});

	it('is refused under a name an entity\'s feed has, naming both', async () => {
		const docs = [entity('note'), entity('tag'), { ...entity('label'), entity: { name: 'label', plural: 'note_tags', table: 'labels' } }];
		const { sync } = await link(docs);
		expect(sync.feeds.map((f) => [f.id, f.entity])).toEqual([['note_tags', 'label'], ['notes', 'note'], ['tags', 'tag']]);
		expect(sync.issues).toEqual([
			{ rule: 'feed_name', severity: 'error', on: 'junction', name: 'note_tag', message: "its feed would be named note_tags, and so is the feed of the entity label. Give label another 'plural:'." },
		]);
	});

	it('reads each end that can put it out of sight, and what that end follows, by SQL name', async () => {
		const docs = [entity('book', {}, SOFT), partOf('note', 'book'), entity('tag', { table_prefix: 'ref_' }, { tenant_scoped: true })];
		const { sync, feed } = await link(docs, { ...withFrontend(), tables: { prefix: 'app_' } });
		expect(feed).toMatchObject({ table: 'app_note_tags', readsTables: ['app_books', 'app_note_tags', 'app_notes', 'ref_tags'] });
		// Read with either end's permission, as its own service's list is: a part's is its owner's.
		expect(feed!.readPermissions).toEqual(['book.read', 'tag.read']);
		expect(sync.tables).toEqual(['app_books', 'app_note_tags', 'app_notes', 'ref_tags']);
	});

	it('is named, with the reason, when one of its ends keeps it out of a set that generates', async () => {
		const warned = async (docs: Doc[], config?: Doc) => {
			const { sync, feed } = await link(docs, config);
			expect(feed).toBeUndefined();
			expect(sync.issues.map((i) => [i.rule, i.severity, i.on, i.name])).toEqual([['junction_rows', 'warning', 'junction', 'note_tag']]);
			return sync.issues[0]!.message;
		};
		const BOTH = 'A link is live when both the entities it joins are.';
		expect(await warned([entity('note'), entity('tag', {}, { api: false })])).toBe(
			`its links are not a live feed, because tag is not one ('api:' is off on it, which leaves no way to it over the network). ${BOTH}`,
		);
		expect(await warned([entity('note', E), entity('tag', { sync: 'api' }, MINE)], {})).toBe(`its links are not a live feed, because tag is not one. ${BOTH}`);
	});

	it('is not named beside an end that asked for a feed and is refused: that error says it', async () => {
		const { sync, feed } = await link([entity('note'), entity('tag', {}, MINE)]);
		expect(feed).toBeUndefined();
		expect(sync.issues.map((i) => i.rule)).toEqual(['user_rows']);
	});
});

describe('what does not work in the browser yet', () => {
	it('`load: on_demand` is said not to be read, only where there is a browser to read it', async () => {
		const docs = [entity('note', { sync: { mode: 'electric', load: 'on_demand' } })];
		const sync = await syncOf(docs, withFrontend());
		expect(sync.issues.map((i) => [i.rule, i.severity, i.name])).toEqual([['on_demand_in_browser', 'warning', 'note']]);
		expect(sync.feeds.map((f) => f.load)).toEqual(['on_demand']);
		expect((await syncOf(docs)).issues).toEqual([]);
		expect(sync.issues[0]!.message).toContain('the generated frontend reads it over REST. Take');
	});

	it('a base and its kinds are read one way, so one on demand puts them all on REST', async () => {
		const docs = [baseOf('file', ['image', 'scan'], E), kindOf('image', 'file', { sync: { mode: 'electric', load: 'on_demand' } }), kindOf('scan', 'file', E), entity('note', E)];
		const modes = browserReads(docs.map((doc) => EntityDefinitionSchema.parse(doc)), 'api');
		expect(Object.fromEntries([...modes].map(([name, read]) => [name, read.mode]))).toEqual({ file: 'api', image: 'api', scan: 'api', note: 'electric' });
		const [said] = (await syncOf(docs, withFrontend())).issues.filter((i) => i.rule === 'on_demand_in_browser');
		expect([said!.name, said!.message]).toEqual(['image', expect.stringContaining("over REST, and with it 'file' and 'scan': a base and its kinds are read one way")]);
	});

	it('a part on demand is warned of wherever it is read: a client is not told when its owner goes', async () => {
		// A part follows only an owner that can drop a row.
		const docs = [entity('a', E, SOFT), entity('image', { sync: { mode: 'electric', load: 'on_demand' } }, PART_OF_A)];
		const { issues } = await syncOf(docs);
		expect(issues.map((i) => [i.rule, i.severity, i.name])).toEqual([['on_demand_follows', 'warning', 'image']]);
		expect(issues[0]!.message).toContain("only while those of 'a' are");
	});
});

/** A save of only `fields` writes `updated_at` and nothing else, so without it a live feed would say nothing (FIELDS-2). */
describe('a live entity with custom fields', () => {
	const OWN: Doc = { custom_fields: true };
	const issuesOf = async (...set: Parameters<typeof syncOf>) => (await refused(...set)).issues;
	const silent = (name: string) => [['custom_fields_silent', 'error', name]];

	it('passes with `timestamps`, as a word or as an object, or implied by a pattern', async () => {
		registerLibraryPattern(definePattern({ name: 'Dated', columns: {}, repositoryClass: 'BaseRepository', repositoryInheritedMethods: [], serviceInheritedMethods: [], impliedBehaviors: ['timestamps'] } as never));
		for (const lead of [entity('lead', E, { ...OWN, behaviors: ['timestamps'] }), entity('lead', E, { ...OWN, behaviors: [{ name: 'timestamps' }] }), entity('lead', { ...E, pattern: 'Dated' }, OWN)]) {
			expect(await refused([lead])).toMatchObject({ feeds: ['leads'], issues: [] });
		}
		_unregisterLibraryPatternForTests('Dated');
	});

	it('is refused without, by its name and with both ways out', async () => {
		const { feeds, issues, messages } = await refused([entity('gift', E, OWN), entity('note', E)]);
		expect(feeds).toEqual(['notes']);
		expect(issues).toEqual(silent('gift'));
		expect(messages).toEqual([
			"'gift' is a live feed and has custom fields, and no 'timestamps': a save that changes only a custom field would change nothing in its row, so no open page would hear of it. Write 'behaviors: [timestamps]' on it (a migration adds created_at and updated_at), or 'sync: api' to read it over REST.",
		]);
		expect(await issuesOf([entity('gift', {}, OWN)], withFrontend())).toEqual(silent('gift'));
	});

	it('is refused with an `updated_at` of its own, with `soft_delete` or `external_id_tracking`, and as a part of an owner that has them', async () => {
		const ownColumn = entity('gift', E, { ...OWN, fields: { updated_at: { type: 'datetime' } } });
		const integrated = entity('gift', { ...E, pattern: 'Integrated' }, OWN);
		const part = [entity('a', E, { behaviors: ['timestamps'] }), partOf('gift', 'a', E, OWN)];
		for (const set of [[ownColumn], [entity('gift', E, { ...OWN, behaviors: ['soft_delete'] })], [entity('gift', E, { ...OWN, behaviors: ['external_id_tracking'] })], [integrated], part]) {
			expect(await issuesOf(set)).toEqual(silent('gift'));
		}
	});

	it('is not asked over REST only, or in a project with no live feeds', async () => {
		expect(await refused([entity('gift', { sync: 'api' }, OWN)])).toMatchObject({ feeds: [], issues: [] });
		expect(await refused([entity('gift', {}, OWN)])).toMatchObject({ feeds: [], issues: [] });
	});
});
