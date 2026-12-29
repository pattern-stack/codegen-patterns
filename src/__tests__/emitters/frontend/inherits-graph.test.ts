/**
 * RFC-0006 §3.4 (#875, S6) — a joined-table child on the client.
 *
 * Runs the frontend emitter over the family copy the frontend smoke compiles
 * (`test/smoke/fixtures-frontend/entities/`, every entity `sync: electric`) and
 * pins what the accessors promise:
 *
 *  - A12 (second half): the descriptor carries BOTH edges of the pair, edge-for-edge
 *    what REL-1's own builder produced (the `inherits` marker is the emitter's, not
 *    the descriptor's);
 *  - the child-to-base hop is an INNER join and carries no `| undefined`;
 *  - `<Child>WithBase`: the type, the fragment, both hooks — on an `electric` child
 *    only, a `sync: api` child gets none;
 *  - a base whose every kind has a child has no create route, so nothing emitted
 *    aims a mutation at it — pinned against the backend's own derivation
 *    (`buildBackendLocals(…).apiSurface.http.routes`), not a copy of it.
 *
 * The byte snapshot of the three family graph files is `test/frontend-graph-golden/inherits/`:
 *   UPDATE_GRAPH_GOLDEN=1 bun test src/__tests__/emitters/frontend/inherits-graph.test.ts
 */

import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { emittedNameViolations } from '../../../../test/_emitted-name-hygiene';
import { buildBackendLocals } from '../../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from '../../backend/_entity-lookup';
import { deriveProjectApiSurface } from '../../../derived/api/project';
import { flatChild, projectSurface, entityRoutes } from '../../../emitters/frontend/emit-utils';
import { createEntityLookup } from '../../../../templates/_shared/entity-naming.mjs';
import { buildClientGraph, emitFrontendSet, loadFrontendEmitContext } from '../../../emitters/frontend/index';
import { buildRelationGraph } from '../../../emitters/relations/build-graph';
import type { FrontendEmitContext } from '../../../emitters/frontend/types';

const ENTITIES = resolve(import.meta.dir, '../../../../test/smoke/fixtures-frontend/entities');
const SNAPSHOT_DIR = resolve(import.meta.dir, '../../../../test/frontend-graph-golden/inherits');
const UPDATE = process.env.UPDATE_GRAPH_GOLDEN === '1';
const SNAPSHOT_FILES = ['graph/meeting.ts', 'graph/communication.ts', 'graph/transcript_communication_part.ts'];

const tmpRoot = mkdtempSync(join(tmpdir(), 'fe-inherits-graph-'));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

function load(entitiesDir: string): FrontendEmitContext {
	const loaded = loadFrontendEmitContext(tmpRoot, { frontend: { auth: { function: null }, sync: { mode: 'electric' } } }, { entitiesDir });
	if (loaded.skip !== undefined) throw new Error(`family fixture failed to load: ${loaded.skip}`);
	return loaded.ctx;
}

const ctx = load(ENTITIES);
const outDir = join(tmpRoot, 'generated');
emitFrontendSet(ctx, outDir);
const read = (rel: string): string => readFileSync(join(outDir, rel), 'utf-8');

describe('inherits on the client graph — the descriptor (A12, second half)', () => {
	const descriptor = read('graph/descriptor.ts');
	const server = buildRelationGraph({
		entities: ctx.entities,
		definitions: ctx.definitions ?? new Map(),
		junctions: ctx.junctions ?? [],
		tenancyColumn: ctx.config.tenancyColumn,
		tablePrefix: ctx.config.tablePrefix,
	});

	it('carries the child-to-base edge, never optional, and the base-to-child edges', () => {
		expect(descriptor).toContain("communication: { kind: 'one', target: 'communications', from: 'id', to: 'id', optional: false }");
		expect(descriptor).toContain("meeting: { kind: 'one', target: 'meetings', from: 'id', to: 'id', optional: true }");
		expect(descriptor).toContain("email: { kind: 'one', target: 'emails', from: 'id', to: 'id', optional: true }");
	});

	it('is edge-for-edge REL-1’s: the marker rides on the edge, not into the descriptor', () => {
		const edges = buildClientGraph(ctx).nodes.flatMap((n) => n.relations.map((r) => `${n.collection}.${r.key}`)).sort();
		const all = server.tables.flatMap((t) => t.edges.map((e) => ({ at: `${t.table}.${e.key}`, state: e.versionState })));
		const serverEdges = all.filter((e) => e.state === undefined).map((e) => e.at).sort();
		// `contact` is `sync: api`, and so is `receipt`, so their rows aren't in the browser: the three edges from a live entity to one of them are left
		// out here (SYNC-3), and no other is.
		expect([...edges, 'accounts.contacts', 'opportunities.primaryContact', 'receipt_notes.receipt'].sort()).toEqual(serverEdges);
		// The one kind of edge the client has not: a version's live edge is a filter, and a join here takes none (VERSION-1).
		expect(all.filter((e) => e.state !== undefined).map((e) => e.at)).toEqual(['price_lists.liveVersion']);
		expect(descriptor).not.toContain('inherits');
	});

	it('names an edge to a leaf entity (no edge of its own) — `communication_participant.party`', () => {
		// `party` declares no relationships, so it has no node: the accessor still has to name it.
		expect(read('graph/communication_participant.ts')).toContain(
			".join({ party: partyCollection }, ({ row, party }) =>",
		);
	});
});

describe('inherits on the client graph — the child accessor (§3.4)', () => {
	const meeting = read('graph/meeting.ts');

	it('INNER-joins the child-to-base hop in the root query, and only that hop', () => {
		expect(meeting).toContain('.innerJoin({ communication: communicationCollection }');
		expect(meeting).not.toMatch(/\.(join|leftJoin)\(\{ communication:/);
		// a transcript's `meeting` is an ordinary to-one: left-joined, still `| undefined`
		expect(meeting).toContain('.join({ meeting: meetingCollection }');
		expect(meeting).toContain('{ meeting: Meeting | undefined }');
	});

	it('types the base hop without `| undefined`', () => {
		expect(meeting).toContain('{ communication: Communication }');
		expect(meeting).not.toContain('{ communication: Communication | undefined }');
	});

	it('emits <Child>WithBase: the fragment and both hooks here, the flat type owned by the api client', () => {
		expect(meeting).toContain("import type { MeetingWithBase } from '../api/meeting';");
		expect(meeting).toContain('export type { MeetingWithBase };');
		expect(meeting).not.toContain('export type MeetingWithBase =');
		expect(meeting).toContain('export function meetingsWithBase(q: InitialQueryBuilder)');
		expect(meeting).toContain('.innerJoin({ base: communicationCollection }, ({ row, base }) => eq(row.id, base.id))');
		expect(meeting).toContain('export function useMeetingsWithBase()');
		expect(meeting).toContain('export function useMeetingWithBase(id: string | null | undefined)');
		const api = read('api/meeting.ts');
		expect(api).toContain("export type MeetingWithBase = globalThis.Omit<Communication, 'kind'> & Meeting;");
		// The keys the DTOs take (HTTP-1): the base's and the child's, never the kind, the id or the tenant.
		expect(api).toMatch(/export type MeetingFlatInput = RuntimeInputOf<MeetingWithBase, 'occurredAt' \| [^>]*'title'[^>]*>;/);
		expect(/MeetingFlatInput = (.*);/.exec(api)![1]).not.toMatch(/'(id|kind|tenantId|createdAt)'/);
		expect(api).toContain('create: (data: MeetingFlatInput): Promise<MeetingWithBase>');
		expect(api).toContain('get: (id: string): Promise<MeetingWithBase>');
		expect(api).toContain('update: (id: string, data: MeetingFlatInput): Promise<MeetingWithBase>');
		expect(read('entities/meeting.ts')).toContain('createEntityHooks<Meeting, MeetingFlatInput, MeetingFlatInput>');
	});

	it('omits the base’s OWN discriminator, not a hard-coded `kind`', () => {
		const dir = join(tmpRoot, 'category-family');
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, 'item.yaml'),
			'entity:\n  name: item\n  plural: items\n  sync: electric\ndiscriminator: category\nfields:\n  category:\n    type: enum\n    choices: [book, film]\n    required: true\n  kind:\n    type: string\n    required: true\n',
		);
		writeFileSync(
			join(dir, 'book.yaml'),
			'entity:\n  name: book\n  plural: books\n  sync: electric\ninherits: item\nfields:\n  title:\n    type: string\n    required: true\n',
		);
		const out = join(tmpRoot, 'category-out');
		emitFrontendSet(load(dir), out);
		const api = readFileSync(join(out, 'api/book.ts'), 'utf-8');
		// the discriminator `category` is omitted; the base's ordinary field `kind` survives into the flat type
		expect(api).toContain("globalThis.Omit<Item, 'category'> & Book");
		expect(api).toContain("export type BookFlatInput = RuntimeInputOf<BookWithBase, 'kind' | 'title'>;");
	});

	it('a child with no writes still imports what its flat input type is made of', () => {
		const dir = join(tmpRoot, 'read-only-family');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'item.yaml'), 'entity:\n  name: item\n  plural: items\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    choices: [book, film]\n    required: true\n');
		writeFileSync(
			join(dir, 'book.yaml'),
			'entity:\n  name: book\n  plural: books\ninherits: item\ngenerate:\n  writes: false\nfields:\n  title:\n    type: string\n    required: true\n',
		);
		const out = join(tmpRoot, 'read-only-out');
		emitFrontendSet(load(dir), out);
		const api = readFileSync(join(out, 'api/book.ts'), 'utf-8');
		expect(api).toContain('RuntimeInputOf<BookWithBase,');
		expect(api).toMatch(/^import \{[^}]*type InputOf[^}]*\} from '\.\.\/request';$/m);
	});

	it('names a child whose plural is not `<name>s` from its own YAML', () => {
		const part = read('graph/transcript_communication_part.ts');
		expect(part).toContain('export function transcriptCommunicationPartsWithBase(');
		expect(part).toContain('export function useTranscriptCommunicationPartsWithBase()');
	});

	it('hides a child whose base is soft-deleted when the base has soft_delete, and only then (D14)', () => {
		const part = read('graph/transcript_communication_part.ts');
		// the fragment and the root hop both carry the filter
		expect(part).toContain(
			'.innerJoin({ base: communicationPartCollection }, ({ row, base }) => eq(row.id, base.id))\n\t\t.where(({ base }) => isNull(base.deletedAt))',
		);
		expect(part).toContain('.where(({ communicationPart }) => isNull(communicationPart.deletedAt))');
		expect(part).toMatch(/import \{ eq, isNull, useLiveQuery/);
		// `communication` has no soft_delete: no filter, no import
		const meeting = read('graph/meeting.ts');
		expect(meeting).not.toContain('isNull');
		expect(meeting).not.toContain('deletedAt');
	});

	it('gives the BASE no WithBase helper', () => {
		expect(read('graph/communication.ts')).not.toContain('WithBase');
	});

	it('gives a `sync: api` family no accessors and no helper (its REST routes already return the flat shape)', () => {
		const dir = join(tmpRoot, 'api-family');
		mkdirSync(dir, { recursive: true });
		for (const name of ['communication', 'meeting', 'email', 'email_thread', 'meeting_transcript']) {
			writeFileSync(join(dir, `${name}.yaml`), readFileSync(join(ENTITIES, `${name}.yaml`), 'utf-8').replace(/^ {2}sync: electric$/m, '  sync: api'));
		}
		const out = join(tmpRoot, 'api-out');
		emitFrontendSet(load(dir), out);
		expect(existsSync(join(out, 'graph/meeting.ts'))).toBe(false);
		// …but its edges are still declared: an `api` root is a deferral, not an error.
		expect(readFileSync(join(out, 'graph/descriptor.ts'), 'utf-8')).toContain("communication: { kind: 'one', target: 'communications'");
	});

	it('an `electric` base reaching an `api` child loses that hop, with a warning (the family itself is refused by R8, in the parser)', () => {
		const dir = join(tmpRoot, 'mixed-family');
		mkdirSync(dir, { recursive: true });
		for (const name of ['communication', 'meeting', 'email', 'email_thread', 'meeting_transcript']) {
			const text = readFileSync(join(ENTITIES, `${name}.yaml`), 'utf-8');
			writeFileSync(join(dir, `${name}.yaml`), name === 'meeting' ? text.replace(/^ {2}sync: electric$/m, '  sync: api') : text);
		}
		expect(buildClientGraph(load(dir)).warnings.join('\n')).toContain("communication.meeting: 'meeting' is not live");
	});
});

describe('a base with a child for every kind has no create route (S5)', () => {
	it('emits no create hook and no POST for communication_part, and keeps both for communication', () => {
		expect(read('api/communication-part.ts')).not.toContain("'POST'");
		// `\b`: `useCreateCommunicationParticipant` is a different hook that shares the prefix.
		expect(read('entities/communication-part.ts')).not.toMatch(/useCreateCommunicationPart\b/);
		expect(read('entities/index.ts')).not.toMatch(/useCreateCommunicationPart\b/);
		expect(read('api/communication.ts')).toContain("'POST'");
		expect(read('entities/communication.ts')).toContain('useCreate: useCreateCommunication,');
		// typed away, in all three places: the hooks, the api stub, the field capabilities
		expect(read('entities/communication-part.ts')).toContain('createEntityHooks<CommunicationPart, never, CommunicationPartUpdateInput>');
		expect(read('api/communication-part.ts')).toContain('create: (_data: never): Promise<CommunicationPart>');
		// The reason for an all-kinds base is the derivation's `createDisabledBy`, with the kinds it names.
		expect(read('api/communication-part.ts')).toContain('No `POST /communication_parts`: communication_part.discriminator (every kind has a child table:');
		expect(read('fields/communication-part.ts')).toContain('create: false,');
		expect(read('fields/communication.ts')).toContain('create: true,');
	});

	it('agrees with the surface the backend’s REAL locals print its controller from, for every entity of the set', () => {
		// buildBackendLocals is what renders the controller (it prints `apiSurface.http.routes`): a route the backend
		// does not generate turns this red if the frontend still emits its mutation.
		const lookup = createEntityLookup(ENTITIES, { tablePrefix: '' });
		const definitions = ctx.definitions!;
		const noCreate: string[] = [];
		// Every entity the frontend has: one with no API is not in it, and has no route to agree on.
		expect([...definitions.keys()].filter((name) => !ctx.entities.some((e) => e.name === name))).toEqual(['billing_secret']);
		for (const { name } of ctx.entities) {
			const locals = buildBackendLocals(lookup.definition(name), { ...withEntities(), entityLookup: lookup });
			const routes = entityRoutes(ctx.entities.find((e) => e.name === name)!, ctx);
			const printed = (handler: string) =>
				(locals.apiSurface as { http: { routes: { handler: string }[] } }).http.routes.some((r) => r.handler === handler);
			expect(routes.list, `${name} list`).toBe(printed('getAll'));
			expect(routes.get, `${name} get`).toBe(printed('getById'));
			expect(routes.create, `${name} create`).toBe(printed('create'));
			expect(routes.update, `${name} update`).toBe(printed('update'));
			expect(routes.delete, `${name} delete`).toBe(printed('remove') || printed('delete'));
			if (!routes.create) noCreate.push(name);
		}
		// `writes: false`, every kind has a child, and no REST at all; communication keeps its base-only kind `message`.
		expect(noCreate.sort()).toEqual(['audit_entry', 'communication_part', 'notice']);
	});
});

describe('an entity generated without writes has no mutation (S6 R2: the emitter reads the derived surface)', () => {
	it('emits no write request, no write hook, and capabilities that say so; its reads stay', () => {
		const api = read('api/audit-entry.ts');
		expect(api).not.toMatch(/'(POST|PATCH|DELETE)'/);
		expect(api).toContain('create: (_data: never)');
		expect(api).toContain('update: (_id: string, _data: never)');
		// The reasons are the derivation's `writesDisabledBy`, not a family's: an entity with no child has no child to point at.
		expect(api).toContain('No `POST /audit_entries`: audit_entry.generate.writes');
		expect(api).toContain('No `DELETE /audit_entries/:id`: audit_entry.generate.writes');
		expect(api).not.toContain('through its child');
		expect(api).not.toContain('RFC-0006');
		expect(read('entities/audit-entry.ts')).toContain('createEntityHooks<AuditEntry, never, never>');
		for (const file of ['entities/audit-entry.ts', 'entities/index.ts']) {
			expect(read(file)).not.toMatch(/use(Create|Update|Delete)AuditEntry\b/);
		}
		expect(read('entities/index.ts')).toMatch(/useAuditEntryList,\n\tuseAuditEntry,\n\tauditEntryKeys,/);
		const fields = read('fields/audit-entry.ts');
		expect(fields).toContain('create: false,');
		expect(fields).toContain('update: false,');
		expect(fields).toContain('delete: false,');
		expect(fields).toContain('list: true,');
	});

	// Item 7 (S6 R2 fixes): the previous test here compared `entityRoutes` with the `useCases` it used to read, i.e.
	// itself. It is deleted; the gate is the test in the S5 describe above, which pins `entityRoutes` against the
	// `apiSurface.http.routes` the backend's REAL `buildBackendLocals` prints its controller from.
});

describe('the whole emitted frontend tree obeys the name hygiene rule (S6 R2 fixes, D15)', () => {
	it('names no lib global (type or `new X`) without `globalThis.` in a file that imports an entity type', () => {
		const files: { path: string; text: string }[] = [];
		const walk = (d: string): void => {
			for (const e of readdirSync(d, { withFileTypes: true })) {
				if (e.isDirectory()) walk(join(d, e.name));
				else if (e.name.endsWith('.ts')) files.push({ path: join(d, e.name), text: readFileSync(join(d, e.name), 'utf-8') });
			}
		};
		walk(outDir);
		expect(files.length).toBeGreaterThan(10);
		expect(emittedNameViolations(files, { values: true })).toEqual([]);
	});
});

describe('an entity with `api: false` is not in the frontend (SYNC-1)', () => {
	const yaml = (name: string, extra: string, block = '') =>
		`entity:\n  name: ${name}\n  plural: ${name}s\n${block}\nfields:\n  note:\n    type: string\n    required: true\n${extra}`;
	const refersTo = (to: string) => `\nrelationships:\n  ${to}:\n    type: belongs_to\n    target: ${to}\n    foreign_key: ${to}_id\n`;
	const emit = (files: Record<string, string>) => {
		const dir = mkdtempSync(join(tmpRoot, 'api-false-'));
		for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `${name}.yaml`), text);
		const c = load(dir);
		const out = join(dir, 'out');
		emitFrontendSet(c, out);
		const files_ = (readdirSync(out, { recursive: true, encoding: 'utf8' }) as string[]).filter((f) => f.endsWith('.ts'));
		return { c, all: new Map(files_.map((f) => [f, readFileSync(join(out, f), 'utf-8')])) };
	};

	it('nothing is emitted for it, in either mode, and no emitted file names it', () => {
		for (const sync of ['  sync: api\n', '']) {
			const { c, all } = emit({ ledger: yaml('ledger', '\napi: false\n', sync), task: yaml('task', refersTo('ledger')), person: yaml('person', '') });
			expect(c.entities.map((e) => e.name)).toEqual(['person', 'task']);
			expect(all.has('collections/task.ts')).toBe(true);
			for (const [file, text] of all) {
				expect(file).not.toContain('ledger');
				// `task` keeps its own key column; nothing resolves it to an entity the browser does not have.
				expect(text.replaceAll(/ledgerId|ledger_id/g, ''), file).not.toMatch(/ledger/i);
			}
		}
	});

	it('an edge to it is dropped with a warning that names both ends and says why', () => {
		const { c } = emit({ ledger: yaml('ledger', '\napi: false\n'), task: yaml('task', refersTo('ledger')) });
		expect(buildClientGraph(c).warnings).toEqual(["task.ledger: 'ledger' has no way for its rows to reach the browser (api: false, or no rest in expose:), so the frontend does not have it — relation skipped"]);
	});

	it('a kind keeps its flat HTTP client when its base has no API, and gets no join to a collection that is not there', () => {
		const base = 'entity:\n  name: asset\n  plural: assets\napi: false\ndiscriminator: kind\nfields:\n  kind:\n    type: enum\n    choices: [image]\n    required: true\n';
		const { all } = emit({ asset: base, image: `${yaml('image', '')}inherits: asset\n`, task: yaml('task', refersTo('image')) });
		expect(all.get('api/image.ts')).toContain('export type ImageWithBase =');
		expect(all.has('collections/asset.ts')).toBe(false);
		for (const text of all.values()) expect(text).not.toContain('assetCollection');
	});

	it('a project where every entity says it has nothing to emit, and says so', () => {
		const dir = mkdtempSync(join(tmpRoot, 'api-false-all-'));
		writeFileSync(join(dir, 'ledger.yaml'), yaml('ledger', '\napi: false\n'));
		expect(loadFrontendEmitContext(tmpRoot, {}, { entitiesDir: dir }).skip).toBe('no entity has a way for its rows to reach the browser (api: false, or no rest in expose:), so there is nothing to load');
	});
});

describe('golden', () => {
	if (UPDATE) {
		it('regenerates the checked-in snapshot', () => {
			rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
			for (const rel of SNAPSHOT_FILES) {
				const dest = join(SNAPSHOT_DIR, rel);
				mkdirSync(join(dest, '..'), { recursive: true });
				writeFileSync(dest, read(rel));
			}
			expect(existsSync(join(SNAPSHOT_DIR, SNAPSHOT_FILES[0]!))).toBe(true);
		});
		return;
	}
	it('graph/meeting.ts, graph/communication.ts and the long-form child are byte-identical to the snapshot', () => {
		for (const rel of SNAPSHOT_FILES) {
			expect(read(rel), `mismatch in ${rel}`).toBe(readFileSync(join(SNAPSHOT_DIR, rel), 'utf-8'));
		}
	});
});

describe('entityRoutes and flatChild never answer for an entity they cannot resolve (Gate 2.5)', () => {
	it('throws, naming the entity, when definitions exist but the surface has no entry for it', () => {
		const ghost = { ...ctx.entities[0]!, name: 'ghost_entity' };
		expect(() => entityRoutes(ghost, ctx)).toThrow(/ghost_entity/);
	});

	it('keeps the permissive answer only for a registry-only context (no definitions)', () => {
		const bare = { ...ctx, definitions: undefined } as FrontendEmitContext;
		const routes = entityRoutes(ctx.entities[0]!, bare);
		expect([routes.create, routes.update, routes.delete]).toEqual([true, true, true]);
	});

	it('flatChild owns the child type names the api client, the hooks and the graph all print', () => {
		const child = ctx.entities.find((e) => e.name === 'meeting')!;
		const flat = flatChild(child, ctx)!;
		expect(flat.withBaseType).toBe('MeetingWithBase');
		expect(flat.flatInputType).toBe('MeetingFlatInput');
		expect(read('api/meeting.ts')).toContain(`export type ${flat.withBaseType} =`);
		expect(read('entities/meeting.ts')).toContain(flat.flatInputType);
		expect(read('graph/meeting.ts')).toContain(`import type { ${flat.withBaseType} } from '../api/meeting'`);
		expect(flatChild(ctx.entities.find((e) => e.name === 'communication')!, ctx)).toBeNull();
	});
});
