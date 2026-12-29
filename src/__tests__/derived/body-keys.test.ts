/**
 * HTTP-1: a write's body holds only what its route takes. The generated schemas themselves, run: the keys the browser
 * client types are the keys the DTOs take, and each key the server owns is refused by name, on a route and on a command.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from '@pattern-stack/wiring/commands';
import yaml from 'yaml';
import type { z } from 'zod';


import { invokeCommand } from '../../../runtime/commands';
import { entityRoutes, writeInputs } from '../../emitters/frontend/emit-utils';
import type { FrontendEmitContext } from '../../emitters/frontend/types';
import { ctx, entry } from '../emitters/frontend/_helpers';
import { evaluate } from './_evaluate';
import { baselineSet, parsedSet, REPO_ROOT, type DefinitionSet } from './_inputs';
import { renderAllBackendFiles } from './_render';
import { RENDER_MATRIX } from './_render-matrix';

const every = (set: DefinitionSet): string[] => set.entities.map((d) => d.entity.name);
const dto = (files: ReadonlyMap<string, string>, verb: 'create' | 'update', name: string) =>
	[...files.keys()].find((path) => path.endsWith(`/dto/${verb}-${name.replaceAll('_', '-')}.dto.ts`));
const FAMILY_DIR = join(REPO_ROOT, 'test/fixtures/inheritance/entities');
const FAMILY = { entities: readdirSync(FAMILY_DIR).sort().map((f) => yaml.parse(readFileSync(join(FAMILY_DIR, f), 'utf8'))), junctions: [] } as DefinitionSet;
const SETS: [string, DefinitionSet][] = [['baseline', baselineSet()], ['family', FAMILY], ...RENDER_MATRIX.map((m): [string, DefinitionSet] => [m.id, m])];

describe("the browser client's input types", () => {
	/** How many lists of parts the sets' creates had, so that comparing them can't pass with none. */
	let compared = 0;
	afterAll(() => expect(compared).toBeGreaterThan(0));
	for (const [id, set] of SETS) {
		it(`${id}: take the keys the create and update DTOs take, and no other`, async () => {
			const files = renderAllBackendFiles(set, every(set));
			const entries = set.entities.map((d) => entry(d.entity.name, d.entity.plural!));
			const frontend: FrontendEmitContext = {
				...ctx(entries, { tenancyColumn: 'tenant_id' }),
				definitions: new Map(parsedSet(set).entities.map((d) => [d.entity.name, d])) as FrontendEmitContext['definitions'],
			};
			for (const e of entries) {
				const inputs = writeInputs(e, frontend)!;
				for (const verb of ['create', 'update'] as const) {
					const path = dto(files, verb, e.name);
					if (!path) continue;
					const schema = Object.entries(await evaluate(files, path)).find(([name]) => /^(Create|Update)\w+Schema$/.test(name) && !name.includes('Own'))![1] as z.ZodObject;
					// Only a create takes lists of parts.
					const lists = verb === 'create' ? inputs.create.lists : [];
					expect([e.name, verb, [...inputs[verb].keys, ...lists.map((l) => l.key)].sort()]).toEqual([e.name, verb, Object.keys(schema.shape).sort()]);
					for (const list of lists) {
						const item = (schema.shape[list.key] as unknown as z.ZodOptional<z.ZodArray<z.ZodObject>>).unwrap().element;
						expect([e.name, list.key, [...list.keys].sort()]).toEqual([e.name, list.key, Object.keys(item.shape).sort()]);
						compared += 1;
					}
					// And the example its document prefills is a body it takes. (A base whose every kind has a child has no create.)
					if (verb === 'create' && !entityRoutes(e, frontend).create) continue;
					expect([e.name, verb, schema.safeParse(schema.meta()!.example).error?.issues ?? []]).toEqual([e.name, verb, []]);
				}
			}
		});
	}
});

describe('a declared field with the name of a column a behavior makes', () => {
	const fields = {
		name: { type: 'string', required: true },
		is_active: { type: 'boolean', nullable: false, default: true },
		valid_from: { type: 'date' },
		valid_to: { type: 'date' },
		created_at: { type: 'datetime' },
		updated_at: { type: 'datetime' },
		deleted_at: { type: 'datetime' },
	};
	const updateOf = async (behaviors: string[]) => {
		const set = { entities: [{ entity: { name: 'offer', plural: 'offers' }, fields, behaviors }], junctions: [] } as unknown as DefinitionSet;
		const files = renderAllBackendFiles(set, ['offer']);
		return (await evaluate(files, dto(files, 'update', 'offer')!)).UpdateOfferSchema as z.ZodType;
	};

	it('is a body key like any other: no behavior makes the column', async () => {
		const at = '2027-01-01T00:00:00Z';
		const body = { isActive: false, validFrom: '2027-01-01', validTo: '2027-02-01', createdAt: at, updatedAt: at, deletedAt: null };
		expect((await updateOf([])).safeParse(body).error?.issues ?? []).toEqual([]);
	});

	it("is the behavior's where it does make it, and the others stay the author's", async () => {
		const update = await updateOf(['timestamps']);
		expect(update.safeParse({ isActive: false, deletedAt: null }).success).toBe(true);
		expect(update.safeParse({ createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z' }).error?.issues[0]?.message).toStartWith("Unknown 'createdAt', 'updatedAt'.");
		expect((await updateOf(['soft_delete'])).safeParse({ deletedAt: null }).error?.issues[0]?.message).toStartWith("Unknown 'deletedAt'.");
	});
});

describe('a key the server owns, or a misspelt one, in a body', () => {
	const target = { database: 'postgres', orm: 'drizzle', wiring: 'pattern-stack', http: 'hono' };
	const ID = '00000000-0000-4000-8000-000000000001';
	let commands: readonly Command<unknown, unknown, unknown>[];
	let ran: unknown[] = [];
	const useCases = new Proxy({}, { get: () => ({ execute: async (...args: unknown[]) => (ran.push(args), null) }) });

	beforeAll(async () => {
		const set = RENDER_MATRIX.find((m) => m.id === 'matrix-api-false')!;
		const files = renderAllBackendFiles(set, every(set), { target });
		commands = (await evaluate(files, 'src/modules/sync-cursors/sync-cursor.commands.ts')).syncCursorCommands as typeof commands;
	});

	const call = async (verb: string, input: unknown): Promise<string | undefined> => {
		ran = [];
		const command = commands.find((c) => c.name === `sync-cursor ${verb}`)!;
		const outcome = await invokeCommand(command, useCases, input, {});
		return outcome.ok ? undefined : (outcome.refusal.data as { issues: { message: string }[] }).issues.map((i) => i.message).join(' | ');
	};

	it('is refused by name on a command with no route, and nothing runs', async () => {
		expect(await call('update', { id: ID, cursr: 'x' })).toStartWith("Unknown 'cursr'. This request takes ");
		expect(await call('update', { id: ID, createdAt: '2027-01-01T00:00:00Z' })).toStartWith("Unknown 'createdAt'.");
		expect(ran).toEqual([]);
		expect(await call('delete', { id: ID, hard: true })).toBe("Unknown 'hard'. This request takes id.");
		expect(ran).toEqual([]);
		// The id is the command's own: it names the row.
		expect(await call('update', { id: ID })).toBeUndefined();
		expect(ran).toEqual([[ID, {}]]);
	});

	it('is refused by the generated create and update of a base, a child, a match: copy, a synced entity and one with custom fields', async () => {
		const eav = RENDER_MATRIX.find((m) => m.id === 'matrix-eav')!;
		const files = new Map([...renderAllBackendFiles(FAMILY, every(FAMILY)), ...renderAllBackendFiles(baselineSet(), ['contact']), ...renderAllBackendFiles(eav, every(eav))]);
		const refusal = async (verb: 'create' | 'update', name: string, schema: string, body: object) =>
			((await evaluate(files, dto(files, verb, name)!))[schema] as z.ZodType).safeParse(body).error?.issues.find((i) => i.code === 'unrecognized_keys')?.message.split('.')[0];
		expect(await refusal('update', 'communication', 'UpdateCommunicationSchema', { kind: 'meeting', source: 'x' })).toBe("Unknown 'kind'");
		expect(await refusal('create', 'meeting', 'CreateMeetingSchema', { title: 'x', kind: 'email', tenantId: ID })).toBe("Unknown 'kind', 'tenantId'");
		expect(await refusal('create', 'communication_note', 'CreateCommunicationNoteSchema', { body: 'x', communicationKind: 'email' })).toBe("Unknown 'communicationKind'");
		expect(await refusal('update', 'contact', 'UpdateContactSchema', { id: ID, provider: 'crm' })).toBe("Unknown 'id', 'provider'");
		// Custom fields: no generated body takes them, and the guide says so (`docs/CONSUMER-SETUP.md`).
		expect(await refusal('create', 'lead', 'CreateLeadSchema', { fields: { tier: 'gold' } })).toBe("Unknown 'fields'");
		expect(await refusal('update', 'lead', 'UpdateLeadSchema', { fields: { tier: 'gold' } })).toBe("Unknown 'fields'");
	});
});
