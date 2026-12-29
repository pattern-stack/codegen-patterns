/**
 * An encrypted column never leaves the app (USER-1, `encryptedIssues`): each way that would give one out, what a project
 * doesn't generate, and the edits, which are made here as a person would make them and asked again.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';

import { encryptedIssues, type EncryptedInput, type EncryptedIssue } from '../../derived/api/encrypted';
import { deriveProjectApiSurface, loadProjectApiContext } from '../../derived/api/project';
import { deriveEntityShapes } from '../../derived/shapes';
import { partsOf } from '../../schema/parts';
import { baseOf, entity, kindOf, partOf, refersTo, type Doc } from './sync/_sync';
import { applyEdits } from './_edits';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const secret = (...names: string[]) => ({ fields: Object.fromEntries(names.map((n) => [n, { type: 'string', nullable: true }])) });
const CLOSED: Doc = { api: false, generate: { commands: false } };

/** What a project generates. */
const NEST: Partial<EncryptedInput> = { ways: ['rest'], commands: false };
const HONO: Partial<EncryptedInput> = { ways: ['rest', 'trpc', 'mcp'], commands: true };
const NO_HTTP: Partial<EncryptedInput> = { ways: [], commands: true };
const ELECTRIC: Partial<EncryptedInput> = { ...NEST, projectMode: 'electric' };

function load(set: Doc[], links: Doc[] = []) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'encrypted-'));
	dirs.push(root);
	for (const dir of ['entities', 'junctions']) fs.mkdirSync(path.join(root, dir));
	for (const doc of set) fs.writeFileSync(path.join(root, 'entities', `${(doc.entity as { name: string }).name}.yaml`), yaml.stringify(doc));
	for (const doc of links) fs.writeFileSync(path.join(root, 'junctions', `${(doc.between as string[]).join('_')}.yaml`), yaml.stringify(doc));
	return loadProjectApiContext(root, null, {
		entitiesDir: path.join(root, 'entities'),
		junctionsDir: path.join(root, 'junctions'),
	});
}
const issuesOf = (project: Partial<EncryptedInput>, set: Doc[], links: Doc[] = []): EncryptedIssue[] =>
	encryptedIssues({ ways: [], commands: false, projectMode: 'api', ...project, relations: load(set, links).relations });

describe('an encrypted column stops the set for every way that would give it out', () => {
	const CASES: Record<string, { project: Partial<EncryptedInput>; over?: Doc; block?: Doc; through: string | null; edits?: string[] }> = {
		'REST': { project: NEST, through: 'REST', edits: ["set 'api: false' at the top level"] },
		'every way in and the commands': {
			project: HONO,
			through: 'REST, tRPC, MCP and the commands table',
			edits: ["set 'api: false' at the top level", "set 'generate: { commands: false }' at the top level"],
		},
		'only tRPC': {
			project: HONO,
			block: { expose: ['trpc'] },
			through: 'tRPC and the commands table',
			edits: ["set 'api: false' at the top level", "set 'generate: { commands: false }' at the top level", "delete 'expose: [trpc]' under 'entity:'"],
		},
		'only MCP': { project: HONO, block: { expose: ['mcp'] }, through: 'MCP and the commands table' },
		'only the commands, with no HTTP': { project: NO_HTTP, through: 'the commands table', edits: ["set 'generate: { commands: false }' at the top level"] },
		'only the commands, beside `api: false`': {
			project: HONO,
			over: { api: false, generate: { writes: false } },
			through: 'the commands table',
			edits: ["set 'generate: { writes: false, commands: false }' at the top level"],
		},
		'a live feed, by the project': { project: ELECTRIC, over: { generate: { commands: false } }, through: 'a live feed', edits: ["set 'api: false' at the top level"] },
		'a live feed, by its own `sync:`': {
			project: { ways: [] },
			block: { sync: { mode: 'electric', load: 'on_demand' } },
			through: 'a live feed',
			edits: ["set 'api: false' at the top level", "set 'sync: api' under 'entity:' of 'grant'"],
		},
		closed: { project: { ...HONO, projectMode: 'electric' }, over: CLOSED, through: null },
		'closed, on a target with no commands': { project: ELECTRIC, over: { api: { enabled: false } }, through: null },
		'open, in a project that generates none of it': { project: {}, through: null },
	};

	for (const [name, { project, over = {}, block = {}, through, edits }] of Object.entries(CASES)) {
		it(`${name}: ${through === null ? 'generates' : 'refused'}`, () => {
			const issues = issuesOf(project, [entity('grant', block, { ...secret('token_encrypted', 'key_encrypted'), ...over })]);
			expect(issues.map((i) => [i.on, i.name])).toEqual(through === null ? [] : [['entity', 'grant']]);
			if (through !== null) expect(issues[0]!.message).toStartWith(`'grant' would give out token_encrypted and key_encrypted through ${through}. `);
			if (edits) expect(issues[0]!.edits).toEqual(edits);
		});
	}

	it('asks the name, whatever made the column, of every type that can hold a ciphertext', () => {
		const field = (type: string) => ({ fields: { blob_encrypted: { type, nullable: true, ...(type === 'enum' ? { choices: ['a'] } : {}) } } });
		const link = (type: string): Doc => ({ pattern: 'Junction', between: ['note', 'tag'], ...field(type) });
		const typed = (type: string) => [
			issuesOf(NEST, [entity('grant', {}, field(type))]).length,
			issuesOf({ projectMode: 'electric' }, [entity('note'), entity('tag')], [link(type)]).length,
		];
		for (const type of ['string', 'json', 'string_array', 'uuid', 'enum']) expect([type, ...typed(type)]).toEqual([type, 1, 1]);
		for (const type of ['boolean', 'integer', 'decimal', 'date', 'datetime']) expect([type, ...typed(type)]).toEqual([type, 0, 0]);
		const key = { relationships: { key: { type: 'belongs_to', target: 'key', foreign_key: 'key_encrypted' } } };
		expect(issuesOf(NEST, [entity('key'), entity('grant', {}, key)]).map((i) => i.name)).toEqual(['grant']);
		expect(issuesOf(NEST, [entity('grant', {}, secret('encrypted_at', 'encrypted', 'is_encrypted_twice', 'unencrypted'))])).toEqual([]);
	});

	it('asks it in any spelling a field may have', () => {
		for (const name of ['TOKEN_ENCRYPTED', 'tokenEncrypted', 'Token_Encrypted']) {
			expect(issuesOf(NEST, [entity('grant', {}, secret(name))])[0]!.message).toContain(`give out ${name} through REST`);
		}
	});
});

describe('through a neighbour', () => {
	const party = (over: Doc = {}) => baseOf('party', ['person'], {}, { fields: { kind: { type: 'enum', choices: ['person'], required: true }, pin_encrypted: { type: 'string', nullable: true } }, ...over });

	it("a kind is read with its base's columns: closing the base is not enough", () => {
		const [issue, ...more] = issuesOf(HONO, [party(CLOSED), kindOf('person', 'party')]);
		expect(more).toEqual([]);
		expect(issue).toMatchObject({ name: 'person', message: expect.stringContaining("give out pin_encrypted of its base 'party' through REST, tRPC, MCP") });
		expect(issuesOf(HONO, [party(CLOSED), kindOf('person', 'party', {}, CLOSED)])).toEqual([]);
	});

	it("a kind's feed streams its own table, so its base's columns are not in it", () => {
		expect(issuesOf({ projectMode: 'electric' }, [party(CLOSED), kindOf('person', 'party')])).toEqual([]);
	});

	it("a base is read without its kinds' columns: a closed kind under an open base is no leak", () => {
		expect(issuesOf(HONO, [baseOf('party', ['person']), kindOf('person', 'party', {}, { ...CLOSED, ...secret('pin_encrypted') })])).toEqual([]);
	});

	it("a `match:` copy of a closed entity's column is in the row that is read, and not in the feed", () => {
		const vault = entity('vault', {}, { ...CLOSED, ...secret('pin_encrypted') });
		const box = (over: Doc = {}) =>
			entity('box', {}, { relationships: { vault: { type: 'belongs_to', target: 'vault', foreign_key: 'vault_id', match: { pin_encrypted: 'pin_encrypted' } } }, ...over });
		expect(issuesOf(HONO, [vault, box()]).map((i) => [i.name, i.message.split('. ')[0]])).toEqual([
			['box', "'box' would give out pin_encrypted through REST, tRPC, MCP and the commands table"],
		]);
		expect(issuesOf({ projectMode: 'electric' }, [vault, box()])).toEqual([]);
	});

	it("a person's reference shows them though they are closed, so a column in it stops the set (PEOPLE-1)", () => {
		const member = entity('member', {}, { tenant_scoped: true, relationships: { user: { type: 'belongs_to', target: 'user', foreign_key: 'user_id' } } });
		const user = (reference: string[], over: Doc = { seen_through: 'member' }) =>
			entity('user', {}, { ...CLOSED, fields: { name: { type: 'string' }, pin_encrypted: { type: 'string', nullable: true } }, shapes: { reference }, ...over });
		const set = [member, user(['name', 'pin_encrypted'])];
		const issues = issuesOf(HONO, set);
		expect(issues.map((i) => [i.name, i.edits])).toEqual([['user', ["take 'pin_encrypted' out of 'shapes.reference'"]]]);
		expect(issues[0]!.message).toStartWith("'user' would give out pin_encrypted in its reference, which every answer that points at a 'user' shows ('seen_through').");
		expect(issuesOf(HONO, issues.reduce(applyEdits, set))).toEqual([]);
		expect(issuesOf(HONO, [member, user(['name', 'pin_encrypted'], {})])).toEqual([]);
	});

	it('a closed entity is in no default read: neither as a part nor as a reference that lists the column', () => {
		const set = [
			entity('safe'),
			partOf('slip', 'safe', {}, { ...CLOSED, ...secret('pin_encrypted') }),
			entity('vault', {}, { ...CLOSED, ...secret('key_encrypted'), shapes: { reference: ['key_encrypted'] } }),
			refersTo('box', 'vault'),
		];
		expect(issuesOf(HONO, set)).toEqual([]);
		const { relations } = load(set);
		const hops = (name: string) => {
			const definition = relations.definitions.get(name)!;
			const parts = partsOf(name, relations.definitions.values());
			return deriveEntityShapes({ definition, parts, lookup: (n) => relations.definitions.get(n)!, referenceOptional: () => true, columns: [], pagingColumn: null }).detailed.hops;
		};
		expect([...hops('safe'), ...hops('box')].map((h) => [h.target, h.exposed])).toEqual([['slip', false], ['vault', false]]);
		const surface = deriveProjectApiSurface({ relations });
		expect(['slip', 'vault'].flatMap((n) => [...surface.entities[n]!.http.routes, ...surface.entities[n]!.commands])).toEqual([]);
	});

	it("an include of the entity comes out with it: once closed, the path would be refused", () => {
		const includes = { api: { includes: { find_by_id: { max_depth: 2, paths: ['vault', 'safe'] } } } };
		const box = entity('box', {}, {
			relationships: {
				vault: { type: 'belongs_to', target: 'vault', foreign_key: 'vault_id' },
				safe: { type: 'belongs_to', target: 'safe', foreign_key: 'safe_id' },
			},
			...includes,
		});
		const set = [box, entity('safe'), entity('vault', {}, secret('key_encrypted'))];
		const [issue] = issuesOf(NEST, set);
		expect(issue!.edits).toEqual(["set 'api: false' at the top level", "take 'vault', and every path through it, out of 'api.includes.find_by_id' of 'box'"]);
		expect(issuesOf(NEST, applyEdits(set, issue!))).toEqual([]);
	});
});

describe('a link', () => {
	const link: Doc = { pattern: 'Junction', between: ['note', 'tag'], fields: { seal_encrypted: { type: 'string', nullable: true } } };
	const note = (over: Doc = {}) => refersTo('note', 'pad', {}, over);
	const includes: Doc = { api: { includes: { find_by_id: { max_depth: 1, paths: ['noteTags', 'pad'] } } } };

	it('is live when both its ends are', () => {
		const set = [entity('pad'), note(), entity('tag')];
		const [issue, ...more] = issuesOf(ELECTRIC, set, [link]);
		expect(more).toEqual([]);
		expect(issue).toMatchObject({ on: 'link', name: 'note_tag', message: expect.stringContaining("The link 'note_tag' would give out seal_encrypted through a live feed. ") });
		expect(issue!.edits).toEqual(["set 'sync: api' under 'entity:' of 'note'"]);
		expect(issuesOf(ELECTRIC, applyEdits(set, issue!), [link])).toEqual([]);
		expect(issuesOf(NEST, set, [link])).toEqual([]);
	});

	it("leaves by an include that names its rows, and an entity's own column beside it is another issue", () => {
		const set = [entity('pad'), note(includes), entity('tag')];
		const [issue] = issuesOf(NEST, set, [link]);
		expect(issue!.message).toContain("through an include of 'note'");
		expect(issue!.edits).toEqual(["take 'noteTags', and every path through it, out of 'api.includes.find_by_id' of 'note'"]);
		expect(issuesOf(NEST, applyEdits(set, issue!), [link])).toEqual([]);
	});
});

/** A link is an entity (PART-3), so nothing here is a rule of its own: it has an `api:` to close, which a junction has not. */
describe('a link that is an entity', () => {
	const noteTag = (over: Doc = {}) =>
		entity('note_tag', {}, {
			...secret('seal_encrypted'),
			relationships: {
				note: { type: 'belongs_to', target: 'note', foreign_key: 'note_id' },
				tag: { type: 'belongs_to', target: 'tag', foreign_key: 'tag_id' },
			},
			unique_indexes: [{ fields: ['note_id', 'tag_id'], natural_key: true }],
			...over,
		});

	it('is refused as any entity is, by its own ways in and its own feed, and generates once closed', () => {
		for (const [project, through] of [[HONO, 'REST, tRPC, MCP and the commands table'], [ELECTRIC, 'REST and a live feed']] as const) {
			const set = [entity('note'), entity('tag'), noteTag()];
			const [issue, ...more] = issuesOf(project, set);
			expect(more).toEqual([]);
			expect(issue).toMatchObject({ on: 'entity', name: 'note_tag', message: expect.stringContaining(`give out seal_encrypted through ${through}. `) });
			expect(issuesOf(project, applyEdits(set, issue!))).toEqual([]);
		}
	});

	it('is refused as a part of one end too, which would read it in full', () => {
		const part = noteTag({
			relationships: {
				note: { type: 'part_of', target: 'note', foreign_key: 'note_id', inverse: 'tags' },
				tag: { type: 'belongs_to', target: 'tag', foreign_key: 'tag_id' },
			},
		});
		expect(issuesOf(NEST, [entity('note'), entity('tag'), part]).map((i) => [i.on, i.name])).toEqual([['entity', 'note_tag']]);
	});
});

describe('the edits, made', () => {
	const own = secret('token_encrypted');

	it('take `sync: electric` out of its family too, and not out of what refers to it', () => {
		const project = { ...NEST };
		const synced = (doc: Doc): Doc => ({ ...doc, entity: { ...(doc.entity as Doc), sync: 'electric' } });
		const set = [baseOf('party', ['person']), kindOf('person', 'party', {}, own), refersTo('box', 'person')].map(synced);
		expect(issuesOf(project, set).map((i) => i.edits)).toEqual([["set 'api: false' at the top level", "set 'sync: api' under 'entity:' of 'person' and 'party'"]]);
	});
	it("take no path out of an entity that is closed too: its 'api:' block goes whole", () => {
		const includes: Doc = { api: { includes: { find_by_id: { max_depth: 1, paths: ['grant'] } } } };
		const set = [entity('grant', {}, own), refersTo('box', 'grant', {}, { ...own, relationships: { grant: { type: 'belongs_to', target: 'grant', foreign_key: 'grant_id' } }, ...includes })];
		expect(issuesOf(NEST, set).map((i) => [i.name, i.edits])).toEqual([
			['box', ["set 'api: false' at the top level"]],
			['grant', ["set 'api: false' at the top level"]],
		]);
	});

	const SETS: Record<string, { project: Partial<EncryptedInput>; set: Doc[] }> = {
		"an 'api:' block where nothing but the commands is generated": {
			project: NO_HTTP,
			set: [entity('pad'), refersTo('grant', 'pad', {}, { ...own, relationships: { pad: { type: 'belongs_to', target: 'pad', foreign_key: 'pad_id' } }, api: { includes: { find_by_id: { max_depth: 1, paths: ['pad'] } } } })],
		},
		'every key in the way': { project: HONO, set: [entity('grant', { expose: ['rest', 'mcp'] }, { ...own, generate: { writes: false } })] },
		"an 'api:' block": { project: NEST, set: [entity('pad'), refersTo('grant', 'pad', {}, { ...own, relationships: { pad: { type: 'belongs_to', target: 'pad', foreign_key: 'pad_id' } }, api: { includes: { find_by_id: { max_depth: 1, paths: ['pad'] } } } })] },
		'a family that syncs by its own word': {
			project: { ...NEST },
			set: [baseOf('party', ['person'], { sync: 'electric' }), kindOf('person', 'party', { sync: 'electric' }, own)],
		},
		'one that something else in the browser refers to': {
			project: { ...NEST },
			set: [entity('grant', { sync: 'electric' }, own), refersTo('box', 'grant', { sync: 'electric' })],
		},
		'a base and its open kind': {
			project: HONO,
			set: [baseOf('party', ['person'], {}, { fields: { kind: { type: 'enum', choices: ['person'], required: true }, pin_encrypted: { type: 'string', nullable: true } } }), kindOf('person', 'party')],
		},
	};
	for (const [name, { project, set }] of Object.entries(SETS)) {
		it(`${name}: the set generates`, () => {
			const issues = issuesOf(project, set);
			expect(issues.length).toBeGreaterThan(0);
			expect(issuesOf(project, issues.reduce(applyEdits, set))).toEqual([]);
		});
	}
});
