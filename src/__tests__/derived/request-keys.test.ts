/**
 * HTTP-1: a request holds only what its route takes. The generated code itself, run: a controller under Nest over fake use
 * cases, and an entity's commands with no HTTP at all. The two HTTP layers are compared on real apps by the parity gate.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Module, type INestApplication, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { withRequester } from '../../../runtime/base-classes/tenant-context';
import { invokeCommand } from '../../../runtime/commands';
import type { Command } from '@pattern-stack/wiring/commands';
import { acting } from '../../../test/_acting';
import { anyClass, evaluate } from './_evaluate';
import { publicRowsFile } from './_public-rows';
import { renderAllBackendFiles } from './_render';
import { RENDER_MATRIX, type MatrixCase } from './_render-matrix';

const matrix = (id: string): MatrixCase => {
	const found = RENDER_MATRIX.find((m) => m.id === id);
	if (!found) throw new Error(`no matrix case '${id}'`);
	return found;
};
const every = (set: MatrixCase): string[] => set.entities.map((d) => d.entity.name);
const ID = '00000000-0000-4000-8000-000000000001';
const PAGING = 'page, cursor, pageSize, sort_by, sort_order';

describe('an eav entity under Nest', () => {
	let app: INestApplication;
	let base: string;
	let ran: string[] = [];

	beforeAll(async () => {
		const set = matrix('matrix-eav');
		const useCases = anyClass();
		const files = renderAllBackendFiles(set, every(set));
		files.set('src/generated/public.ts', publicRowsFile(set));
		const { LeadController } = await evaluate(files, 'src/modules/leads/lead.controller.ts', { '.use-case.ts': useCases });
		const controller = LeadController as Type;
		const providers = (Reflect.getMetadata('design:paramtypes', controller) as Type[]).map((provide) => ({
			provide,
			useValue: { execute: async () => (ran.push(provide.name), []) },
		}));
		@Module({ controllers: [controller], providers })
		class AppModule {}
		app = await NestFactory.create(AppModule, { logger: false });
		// A generated route is a 401 without a sign-in: the same person for every request.
		app.use((_req: unknown, _res: unknown, next: () => void) => void withRequester({ userId: 'ann' }, async () => next()));
		await app.listen(0, '127.0.0.1'); // where it is called: a port free on every address may be another process's there
		base = await app.getUrl();
	});
	afterAll(() => app.close());

	const get = async (path: string): Promise<{ status: number; said: string | undefined }> => {
		ran = [];
		const res = await fetch(`${base}${path}`);
		const body = (await res.json().catch(() => null)) as { issues?: { message: string }[] } | null;
		return { status: res.status, said: body?.issues?.[0]?.message };
	};

	it('with-fields refuses ?page=2: it is not paged, and page one again would look like page two', async () => {
		expect(await get('/leads/with-fields?page=2')).toEqual({ status: 400, said: "Unknown 'page'. This request takes no keys." });
		expect(ran).toEqual([]);
		expect((await get('/leads/with-fields')).status).toBe(200);
		expect(ran).toEqual(['ListLeadsWithFieldsUseCase']);
	});

	it('a body that is not JSON is refused on a create and an update, before anything reads it; none at all is empty', async () => {
		const sent = async (method: string, path: string, init: RequestInit) => {
			ran = [];
			const res = await fetch(`${base}${path}`, { method, ...init });
			return { status: res.status, said: ((await res.json()) as { message?: string }).message };
		};
		const refused = { status: 400, said: 'Send the body as JSON, with the header content-type: application/json.' };
		for (const [method, path] of [['PATCH', `/leads/${ID}`], ['POST', '/leads']] as const) {
			expect(await sent(method, path, { body: JSON.stringify({ name: 'x' }) })).toEqual(refused);
			expect(await sent(method, path, { body: new URLSearchParams({ name: 'x' }) })).toEqual(refused);
			expect(ran).toEqual([]);
		}
		// The parser reads the body before the pipe looks at the id, and so does Hono's route.
		expect(await sent('PATCH', '/leads/not-a-uuid', { body: 'x' })).toEqual(refused);
		expect((await sent('PATCH', `/leads/${ID}`, {})).status).toBe(200);
		expect(ran).toEqual(['UpdateLeadUseCase']);
	});

	it('a find with its fields refuses an include, which it can not read', async () => {
		expect(await get(`/leads/${ID}/with-fields?include=user`)).toEqual({ status: 400, said: "Unknown 'include'. This request takes no keys." });
	});

	it('a repeated include is a 400 that names it, on the list and on the find', async () => {
		for (const path of ['/leads', `/leads/${ID}`]) {
			expect(await get(`${path}?include=a&include=b`)).toEqual({ status: 400, said: 'Invalid input: expected string, received array' });
		}
	});
});

describe("an entity with no route (api: false): its commands", () => {
	const set = matrix('matrix-api-false');
	const target = { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' };
	let commands: readonly Command<unknown, unknown, unknown>[];
	let ran = 0;
	const useCases = new Proxy({}, { get: () => ({ execute: async () => ((ran += 1), null) }) });

	beforeAll(async () => {
		const files = renderAllBackendFiles(set, every(set), { target });
		const { syncCursorCommands } = await evaluate(files, 'src/modules/sync-cursors/sync-cursor.commands.ts');
		commands = syncCursorCommands as typeof commands;
	});

	const call = async (verb: string, input: unknown): Promise<string | undefined> => {
		const command = commands.find((c) => c.name === `sync-cursor ${verb}`);
		if (!command) throw new Error(`no command 'sync-cursor ${verb}': ${commands.map((c) => c.name).join(', ')}`);
		const outcome = await invokeCommand(command, useCases, input, {});
		return outcome.ok ? undefined : ((outcome.refusal.data as { issues?: { message: string }[] }).issues?.[0]?.message ?? outcome.refusal.detail);
	};

	it('a list refuses a key it does not take, in words that name no route', async () => {
		ran = 0;
		expect(await call('list', { status: 'done' })).toBe(`Unknown 'status'. This request takes ${PAGING}, include.`);
		expect(ran).toBe(0);
		expect(await call('list', {})).toBeUndefined();
		expect(ran).toBe(1);
	});

	it("a find names its id among what it takes, because no path carries it here", async () => {
		expect(await call('find', { id: ID, fields: 'all' })).toBe("Unknown 'fields'. This request takes id, include.");
	});
});

describe('an update of custom fields alone, from code (no body has them on this base)', () => {
	for (const behaviors of [['timestamps'], []]) {
		it(`is an update of the row too, with ${behaviors.length > 0 ? 'timestamps' : 'none'}: its event is recorded, and nothing for no fields`, async () => {
			const set = structuredClone(matrix('matrix-eav')) as MatrixCase;
			(set.entities.find((d) => d.entity.name === 'lead') as { behaviors: string[] }).behaviors = behaviors;
			const files = renderAllBackendFiles(set, every(set));
			const { UpdateLeadUseCase } = await evaluate(files, 'src/modules/leads/use-cases/update-lead.use-case.ts', { '.service.ts': anyClass() });
			// The generated service itself: it declares `update`, and has to hand on what the use case says (LAYER-3b).
			const { LeadService } = await evaluate(files, 'src/modules/leads/lead.service.ts', { '.repository.ts': anyClass(), '/field-value.service.ts': anyClass() });
			const row = { id: ID, userId: ID };
			const written: string[] = [];
			const events: string[] = [];
			const eventBus = { publishMany: async (published: { type: string }[]) => void events.push(...published.map((e) => e.type)) };
			const repository = { findForWrite: async () => row, update: async () => (written.push('row'), row), tenantOf: () => undefined, isDeleted: () => false, isEncrypted: () => false };
			const useCase = new (UpdateLeadUseCase as new (...args: unknown[]) => { execute(id: string, dto: object): Promise<unknown> })(
				acting({ holds: ['lead.update'] }, Object.assign(new (LeadService as new (...args: unknown[]) => object)(repository), { eventBus })),
				{ requireFieldsWrite: () => undefined, upsertFieldsTransactional: async (...args: unknown[]) => void written.push(JSON.stringify(args[3])) },
				{ transaction: (fn: (tx: object) => Promise<unknown>) => fn({}) },
			);
			await useCase.execute(ID, { fields: {} });
			await useCase.execute(ID, {});
			expect([written, events]).toEqual([[], []]);
			await useCase.execute(ID, { fields: { tier: 'gold' } });
			expect([written, events]).toEqual([['row', '{"tier":"gold"}'], ['lead.updated']]);
		});
	}
});

describe("a list's default sort, where `created_at` is declared and no behavior makes it", () => {
	const DECLARED = { created_at: { type: 'datetime' } };
	const SETS: Record<string, { entities: object[]; service: string; file: string; list: string }> = {
		'an entity': {
			entities: [{ entity: { name: 'offer', plural: 'offers' }, fields: { name: { type: 'string', required: true }, ...DECLARED } }],
			service: 'OfferService', file: 'src/modules/offers/offer.service.ts', list: 'list',
		},
		'a family child': {
			entities: [
				{ entity: { name: 'offer', plural: 'offers' }, discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['gift'], required: true }, ...DECLARED } },
				{ entity: { name: 'gift', plural: 'gifts' }, inherits: 'offer', fields: { name: { type: 'string', required: true } } },
			],
			service: 'GiftService', file: 'src/modules/gifts/gift.service.ts', list: 'listFlat',
		},
	};
	for (const [name, { entities, service, file, list }] of Object.entries(SETS)) {
		it(`${name}: the id, as the document says; and the column when it is asked for`, async () => {
			const set = { entities, junctions: [] } as unknown as MatrixCase;
			const Service = (await evaluate(renderAllBackendFiles(set, every(set)), file, { '.repository.ts': anyClass() }))[service] as new (repository: object) => {
				page(query?: object): Promise<unknown>;
			};
			const sorts: { column: string }[][] = [];
			const read = async (options: { sort: { column: string }[] }) => (sorts.push(options.sort), []);
			const page = acting({ holds: ['offer.read', 'gift.read'] }, new Service({ [list]: read, list: read, listFlat: read, count: async () => 0, countFlat: async () => 0 }));
			await page.page({});
			await page.page({ sort_by: 'created_at', sort_order: 'asc' });
			expect(sorts.map((terms) => terms.map((t) => t.column))).toEqual([['id'], ['createdAt', 'id']]);
		});
	}
});

describe('the events of a row, where a declared field has a column name of a behavior', () => {
	const BEFORE = { id: ID, name: 'a', createdAt: 'c1', updatedAt: 'u1', deletedAt: 'd1' };
	const AFTER = { ...BEFORE, name: 'b', createdAt: 'c2', updatedAt: 'u2', deletedAt: null };
	const DATES = { created_at: { type: 'datetime' }, updated_at: { type: 'datetime' }, deleted_at: { type: 'datetime' } };
	const changedBy = async (entities: object[], file: string, service: string): Promise<string[]> => {
		const set = { entities, junctions: [] } as unknown as MatrixCase;
		const Service = (await evaluate(renderAllBackendFiles(set, every(set)), file, { '.repository.ts': Object.assign(anyClass(), { GIFT_BASE_KEYS: new Set(['id', 'kind', 'createdAt']) }) }))[service] as new (...args: unknown[]) => {
			update(id: string, input: object): Promise<unknown>;
		};
		const events: { type: string; payload: { fieldName?: string; snapshot?: object } }[] = [];
		const made = new Service({ findForWrite: async () => BEFORE, update: async () => AFTER, tenantOf: () => undefined, isDeleted: () => false, isEncrypted: () => false, transaction: (fn: (tx: object) => Promise<unknown>) => fn({}) });
		Object.assign(made, { eventBus: { publishMany: async (published: typeof events) => void events.push(...published) } });
		await acting({ holds: ['offer.update', 'gift.update'] }, made).update(ID, { name: 'b' });
		const changes = events.flatMap((e) => (e.type.endsWith('.field_changed') ? [`${e.type.split('.')[0]}.${e.payload.fieldName}`] : []));
		// What the snapshot holds is what can be announced as changed.
		const own = events[0]!.payload.snapshot as Record<string, unknown>;
		for (const key of ['createdAt', 'updatedAt', 'deletedAt']) expect([key, key in own]).toEqual([key, changes.includes(`${events[0]!.type.split('.')[0]}.${key}`)]);
		return changes.sort();
	};
	const offer = (fields: object, behaviors: string[]) => [{ entity: { name: 'offer', plural: 'offers' }, fields: { name: { type: 'string', required: true }, ...fields }, behaviors }];
	const FILE = 'src/modules/offers/offer.service.ts';

	it("hold what the author declared: a client can change it, so the audit trail says that it did", async () => {
		expect(await changedBy(offer(DATES, []), FILE, 'OfferService')).toEqual(['offer.createdAt', 'offer.deletedAt', 'offer.name', 'offer.updatedAt']);
	});

	it("leave out what a behavior keeps", async () => {
		expect(await changedBy(offer({}, ['timestamps', 'soft_delete']), FILE, 'OfferService')).toEqual(['offer.name']);
		expect(await changedBy(offer({ deleted_at: DATES.deleted_at }, ['timestamps']), FILE, 'OfferService')).toEqual(['offer.deletedAt', 'offer.name']);
	});

	it("a family child's hold its base's, by what the base says", async () => {
		const family = (fields: object, behaviors: string[]) => [
			{ entity: { name: 'offer', plural: 'offers' }, discriminator: 'kind', fields: { kind: { type: 'enum', choices: ['gift'], required: true }, ...fields }, behaviors },
			{ entity: { name: 'gift', plural: 'gifts' }, inherits: 'offer', fields: { name: { type: 'string', required: true } } },
		];
		expect(await changedBy(family({ created_at: DATES.created_at }, []), 'src/modules/gifts/gift.service.ts', 'GiftService')).toEqual(['gift.createdAt', 'gift.name', 'offer.createdAt']);
		expect(await changedBy(family({}, ['timestamps']), 'src/modules/gifts/gift.service.ts', 'GiftService')).toEqual(['gift.name']);
	});
});
