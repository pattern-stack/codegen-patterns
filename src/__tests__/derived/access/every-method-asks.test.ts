/**
 * ACCESS-2c-2, gates 2 and 3: the services themselves, called.
 *
 * Gate 2 builds each of the baseline's services over a repository that throws when it is touched, and calls every method the
 * derivation lists, `count`, `exists` and the library's finders included. Somebody who holds nothing is refused, by the
 * permission the method needs. Somebody who holds everything but one of its permissions is refused for that one. And
 * somebody who holds its own alone reaches the repository: so it asks for that and nothing else, and nothing before it.
 *
 * Gate 3 holds the library's bases, for a service of an app's own: `assertEveryMethodAsks` over one small subclass of each.
 * A base with no subclass here fails. (A generated junction's service is held by the access smoke.)
 */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';

import { asActor, assertEveryMethodAsks, TouchedError, untouched } from '../../../../runtime/access/testing';
import { ActivityEntityService, type IActivityEntityRepository } from '../../../../runtime/base-classes/activity-entity-service';
import { BaseService, type IBaseRepository } from '../../../../runtime/base-classes/base-service';
import { IntegratedEntityService, type IIntegratedEntityRepository } from '../../../../runtime/base-classes/integrated-entity-service';
import { KnowledgeEntityService } from '../../../../runtime/base-classes/knowledge-entity-service';
import { MetadataEntityService, type IMetadataEntityRepository } from '../../../../runtime/base-classes/metadata-entity-service';
import { libraryReadsOf } from '../../../../runtime/base-classes/read-surface';
import { ForbiddenError } from '../../../../runtime/errors';
import { requirementsFor } from '../../../derived/access';
import { emittedStem } from '../../../config/file-naming';
import { baselineSet, deriveSet, REPO_ROOT, type DefinitionSet } from '../_inputs';
import { renderAllBackendFiles } from '../_render';

const MODULES = path.join(REPO_ROOT, 'test/baseline/packages/api/src/modules');
const ID = '00000000-0000-4000-8000-000000000001';
/** Arguments by the parameter's name: what each generated body needs before it reaches its repository. */
const ARGUMENTS: Readonly<Record<string, unknown>> = { id: ID, ids: [ID], tx: undefined, opts: undefined };
const argument = (name: string): unknown => (name in ARGUMENTS ? ARGUMENTS[name] : {});

/**
 * What a method does for somebody who holds its permissions, when it is not to reach the repository: an owner that no
 * create made is refused (PART-4), and an ask writes nothing.
 */
const WITHOUT_REPOSITORY: Partial<Record<string, string>> = { create_with_owner: 'refused the owner', create_with_owner_ask: 'answered' };
const ended = (reached: unknown): unknown => {
	if (reached instanceof TouchedError) return 'the repository';
	if (reached instanceof Error && /create returned on this same transaction/.test(reached.message)) return 'refused the owner';
	return typeof reached === 'object' && reached !== null && 'answered' in reached ? 'answered' : reached;
};

/** What a call as somebody who holds `holds` ends in. */
const outcome = (holds: readonly string[], call: () => unknown): Promise<unknown> =>
	asActor({ holds }, async () => {
		try {
			return { answered: await call() };
		} catch (err: unknown) {
			return err;
		}
	});

describe("the baseline's services", () => {
	const set = baselineSet();
	const surfaces = deriveSet(set);
	const requirements = requirementsFor(set.entities);
	const files = (fs.readdirSync(MODULES, { recursive: true }) as string[]).filter((f) => f.endsWith('.service.ts'));

	it('are one for each entity', () => {
		expect(files.length).toBe(set.entities.length);
	});

	for (const [name, surface] of surfaces) {
		it(`${name}: each method asks for exactly what the catalog says, before anything else`, async () => {
			const file = files.find((f) => path.basename(f) === `${emittedStem(name)}.service.ts`)!;
			const { PERMISSIONS } = (await import(path.join(MODULES, '../generated/permissions.ts'))) as { PERMISSIONS: readonly string[] };
			const module = (await import(path.join(MODULES, file))) as Record<string, new (...parts: unknown[]) => Record<string, (...args: unknown[]) => unknown>>;
			const Service = module[`${surface.className}Service`]!;
			const service = new Service(...Array.from({ length: Service.length }, (_, i) => untouched(`part ${i + 1}`)));

			const derived = surface.service.methods.filter((m) => requirements.ofMethod(name, m) !== null);
			// Nothing of the library's is left out: only an app's own base has methods codegen can't see.
			expect(derived.length).toBe(surface.service.methods.length);
			let ran = 0;
			for (const m of derived) {
				const own = requirements.ofMethod(name, m)!.filter((r) => r.onRowKind === undefined).map((r) => r.permission);
				const call = () => service[m.name]!(...m.params.map((p) => argument(p.name)));
				const refusedFor = async (holds: readonly string[]) => {
					const err = await outcome(holds, call);
					return err instanceof ForbiddenError ? err.details?.['permission'] : err;
				};
				expect({ method: m.name, holding: 'nothing', refusedFor: await refusedFor([]) }).toEqual({ method: m.name, holding: 'nothing', refusedFor: own[0] });
				for (const missing of own) {
					const all = PERMISSIONS.filter((p) => p !== missing);
					expect({ method: m.name, without: missing, refusedFor: await refusedFor(all) }).toEqual({ method: m.name, without: missing, refusedFor: missing });
				}
				const reached = await outcome(own, call);
				expect({ method: m.name, holding: own, reached: ended(reached) }).toEqual({ method: m.name, holding: own, reached: WITHOUT_REPOSITORY[m.kind] ?? 'the repository' });
				ran++;
			}
			expect(ran).toBe(derived.length);
			expect(ran).toBeGreaterThanOrEqual(7);
		});
	}
});

describe('a base that asks for its kinds', () => {
	// Generated here, over a stub: the access fixture's `asset`, whose grants don't cover an `image`.
	const dir = fs.mkdtempSync(path.join(import.meta.dir, '.kinds-'));
	afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
	const entities = path.join(REPO_ROOT, 'test/fixtures/access/entities');
	const NAME = { name: { type: 'string', required: true } };
	const part = (owner: string, inverse: string) => ({ relationships: { [owner]: { type: 'part_of', target: owner, foreign_key: `${owner}_id`, inverse } } });
	const base = (kinds: string[]) => ({ discriminator: 'kind', fields: { kind: { type: 'enum', choices: kinds, required: true }, ...NAME } });
	const set = {
		entities: [
			...['asset', 'image'].map((name) => yaml.parse(fs.readFileSync(path.join(entities, `${name}.yaml`), 'utf8'))),
			// A memo is part of an album, and an album is a box's holder told apart from the others: so a memo asks for two.
			{ entity: { name: 'box', plural: 'boxes' }, fields: NAME },
			{ entity: { name: 'holder', plural: 'holders' }, access: { grant_children_automatically: false }, ...base(['album', 'sleeve']), ...part('box', 'holders') },
			{ entity: { name: 'album', plural: 'albums' }, inherits: 'holder', fields: { cover: { type: 'string' } } },
			{ entity: { name: 'document', plural: 'documents' }, ...base(['memo', 'upload']) },
			{ entity: { name: 'memo', plural: 'memos' }, inherits: 'document', fields: { body: { type: 'string' } }, ...part('album', 'memos') },
		],
		junctions: [],
	} as unknown as DefinitionSet;
	for (const [file, text] of renderAllBackendFiles(set, set.entities.map((e) => e.entity.name))) {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), text);
	}
	// The manifest the repositories take their scope from: no repository runs here.
	fs.mkdirSync(path.join(dir, 'src/generated'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'src/generated/relations.ts'), 'export const SCOPES = {};\nexport const CASCADES = {};\n');
	type Service = Record<string, (...args: unknown[]) => Promise<unknown>>;
	/** The service over a repository that says the row is `kind`, and what it was made to do. */
	async function over(kind: string | null, file = 'files/assets/asset.service.ts'): Promise<{ service: Service; did: string[]; given: Record<string, unknown[]> }> {
		const [Service] = Object.values((await import(path.join(dir, 'src/modules', file))) as Record<string, new (repository: object) => Service>);
		const did: string[] = [];
		const given: Record<string, unknown[]> = {};
		const row = kind === null ? null : { id: ID, kind };
		const answers: Record<string, unknown> = { kindOf: kind, findKindById: row, delete: row, update: row, findForWrite: row, findAllKinds: [], listKind: [], countKind: 0 };
		const repository = Object.fromEntries(Object.entries(answers).map(([name, value]) => [name, async (...args: unknown[]) => (did.push(name), (given[name] = args), value)]));
		return { service: new Service!({ ...repository, tenantOf: () => undefined }), did, given };
	}
	const ASSETS = ['asset.read', 'asset.update', 'asset.delete'];
	const holding = (holds: string[], call: () => Promise<unknown>) =>
		asActor({ holds }, () => call().then(() => 'done', (err: Error) => (err instanceof ForbiddenError ? `refused ${err.details?.['permission']}` : `${err.name}: ${err.message}`)));

	it("a row of a kind: its own permission too, before it is changed, and before its rows are read or handed out", async () => {
		const calls: [string, unknown[], string][] = [
			['delete', [ID], 'delete'],
			['update', [ID, { name: 'b' }], 'update'],
			// Nothing to change still reads the row and hands it back (HTTP-1), so it asks as much.
			['update', [ID, {}], 'update'],
			['findKindById', [ID], 'read'],
			['findAllKinds', [], 'read'],
			['findAllKinds', [{ kinds: ['upload', 'image'] }], 'read'],
			['listKind', ['image'], 'read'],
			['countKind', ['image'], 'read'],
		];
		for (const [method, args, action] of calls) {
			const { service, did } = await over('image');
			expect([method, await holding(ASSETS, () => service[method]!(...args))]).toEqual([method, `refused image.${action}`]);
			// Which kind it is, a row says; past that nothing ran.
			expect([method, did.filter((name) => name !== 'kindOf' && name !== 'findKindById')]).toEqual([method, []]);
			expect([method, await holding([...ASSETS, `image.${action}`], () => service[method]!(...args))]).toEqual([method, 'done']);
		}
	});

	it("which kind a row is, is read on the caller's transaction, or a row made earlier in it would not be found", async () => {
		const tx = { of: 'the caller' };
		for (const [method, args] of [['delete', [ID, tx]], ['update', [ID, { name: 'b' }, tx]]] as const) {
			const { service, given } = await over('image');
			// Refused on the kind, so the look-up is all that ran.
			expect([method, await holding(ASSETS, () => service[method]!(...args))]).toEqual([method, `refused image.${method}`]);
			expect([method, given['kindOf']![0]]).toEqual([method, ID]);
			expect(given['kindOf']![1]).toBe(tx);
		}
	});

	it('a kind that needs two permissions: both, whichever one is missing', async () => {
		const calls: [string, unknown[], string][] = [
			['delete', [ID], 'update'],
			['update', [ID, { name: 'b' }], 'update'],
			// Nothing to change still reads the row and hands it back (HTTP-1), so it asks as much.
			['update', [ID, {}], 'update'],
			['findKindById', [ID], 'read'],
			['findAllKinds', [], 'read'],
			['listKind', ['memo'], 'read'],
			['countKind', ['memo'], 'read'],
		];
		const DOCUMENTS = ['document.read', 'document.update', 'document.delete'];
		for (const [method, args, action] of calls) {
			const both = [`box.${action}`, `album.${action}`];
			for (const missing of both) {
				const { service, did } = await over('memo', 'documents/document.service.ts');
				const holds = [...DOCUMENTS, ...both.filter((p) => p !== missing)];
				expect([method, await holding(holds, () => service[method]!(...args))]).toEqual([method, `refused ${missing}`]);
				expect([method, did.filter((name) => name !== 'kindOf' && name !== 'findKindById')]).toEqual([method, []]);
			}
			const { service } = await over('memo', 'documents/document.service.ts');
			expect([method, await holding([...DOCUMENTS, ...both], () => service[method]!(...args))]).toEqual([method, 'done']);
		}
	});

	it('a row that is only the base’s asks for no kind', async () => {
		const { service, did } = await over('upload');
		expect(await holding(ASSETS, () => service.delete!(ID))).toBe('done');
		expect(await holding(ASSETS, () => service.findAllKinds!({ kinds: ['upload'] }))).toBe('done');
		expect(did).toEqual(['kindOf', 'delete', 'findAllKinds']);
	});

	it('no row: not found, there and then. One that appears between the two statements would be written with its kind unasked', async () => {
		for (const [method, args] of [['delete', [ID]], ['update', [ID, { name: 'b' }]], ['update', [ID, {}]]] as const) {
			const { service, did } = await over(null);
			expect(await holding(ASSETS, () => service[method]!(...args))).toBe(`NotFoundError: Asset ${ID} not found`);
			expect([method, did]).toEqual([method, ['kindOf']]);
		}
	});
});

describe("the library's service bases", () => {
	interface Row {
		id: string;
	}
	const READS = { findById: [ID], findByIds: [[ID]], list: [], count: [], exists: [ID] } as const;
	class OverBase extends BaseService<IBaseRepository<Row>, Row> {
		protected override requireRead(): void {
			this.access.require('row.read');
		}
	}
	class OverActivity extends ActivityEntityService<IActivityEntityRepository<Row>, Row> {
		protected override requireRead(): void {
			this.access.require('row.read');
		}
	}
	class OverIntegrated extends IntegratedEntityService<IIntegratedEntityRepository<Row>, Row> {
		protected override requireRead(): void {
			this.access.require('row.read');
		}
	}
	class OverMetadata extends MetadataEntityService<IMetadataEntityRepository<Row>, Row> {
		protected override requireRead(): void {
			this.access.require('row.read');
		}
	}
	class OverKnowledge extends KnowledgeEntityService<IBaseRepository<Row>, Row> {
		protected override requireRead(): void {
			this.access.require('row.read');
		}
	}

	/** By the base's own file, so one added to the library has to be added here. */
	const HELD: Record<string, () => Promise<void>> = {
		'base-service.ts': () => assertEveryMethodAsks(new OverBase(untouched('rows')), READS),
		'activity-entity-service.ts': () =>
			assertEveryMethodAsks(new OverActivity(untouched('rows')), {
				...READS,
				findByDateRange: [new Date(0), new Date(1)],
				findByUser: [ID],
				findBySubject: [ID],
				findRecent: [ID],
			}),
		'integrated-entity-service.ts': () => assertEveryMethodAsks(new OverIntegrated(untouched('rows')), { ...READS, findByExternalId: ['x'], findManyByExternalIds: [['x']] }),
		'metadata-entity-service.ts': () =>
			assertEveryMethodAsks(new OverMetadata(untouched('rows')), { ...READS, findByEntityIdAndType: [ID, 'contact'], listByEntity: [ID], listHistory: [ID] }),
		'knowledge-entity-service.ts': () => assertEveryMethodAsks(new OverKnowledge(untouched('rows')), READS),
	};

	it('say which reads they have, and those are all of them: what a base in between may not replace is asked of them', () => {
		const said = [BaseService, ActivityEntityService, IntegratedEntityService, MetadataEntityService, KnowledgeEntityService].map((base) => [base.name, libraryReadsOf(base)]);
		// The rows the types owe above, `READS` and each one's own.
		expect(said).toEqual([
			['BaseService', Object.keys(READS)],
			['ActivityEntityService', ['findByDateRange', 'findByUser', 'findBySubject', 'findRecent']],
			['IntegratedEntityService', ['findByExternalId', 'findManyByExternalIds']],
			['MetadataEntityService', ['findByEntityIdAndType', 'listByEntity', 'listHistory']],
			['KnowledgeEntityService', []],
		]);
	});

	it('are the ones held here', () => {
		const bases = fs.readdirSync(path.join(REPO_ROOT, 'runtime/base-classes')).filter((f) => f.endsWith('-service.ts'));
		expect(bases.sort()).toEqual(Object.keys(HELD).sort());
	});

	for (const [file, held] of Object.entries(HELD)) {
		it(`${file}: every method asks`, () => held());
	}
});
