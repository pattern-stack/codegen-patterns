/**
 * PART-3 (#958 for these names): `valid_from`, `valid_to` and `is_active` are ordinary fields.
 *
 * They were kept out of every create and update DTO for a `temporal_validity` behavior that doesn't exist, so an entity
 * with a required `valid_from` could not be created over HTTP: the DTO dropped the value and Postgres refused the row.
 * The generated DTOs are loaded and parsed here, not matched as text.
 */

import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { renderAllBackendFiles } from '../derived/_render';

const REPO = path.resolve(import.meta.dir, '../../..');
// Inside the repo's node_modules, so the generated files' bare `zod` import resolves.
const SCRATCH = fs.mkdtempSync(path.join(REPO, 'node_modules', '.cache-validity-dto-'));
afterAll(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const tariff = {
	entity: { name: 'tariff', plural: 'tariffs' },
	behaviors: ['timestamps'],
	fields: {
		label: { type: 'string', required: true },
		valid_from: { type: 'date', required: true },
		valid_to: { type: 'date', nullable: true },
		is_active: { type: 'boolean', nullable: false, default: true },
	},
};
/** `required: true` with a `default:`, and `nullable: false` with one: the two ways to say "the database can fill it". */
const permit = {
	entity: { name: 'permit', plural: 'permits' },
	fields: {
		valid_from: { type: 'datetime', required: true, default: 'now' },
		valid_to: { type: 'datetime', nullable: false, default: 'now' },
	},
};

for (const [rel, text] of renderAllBackendFiles({ entities: [tariff, permit] } as never, ['tariff', 'permit'])) {
	if (!rel.includes('/dto/')) continue;
	const target = path.join(SCRATCH, rel);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, text);
}
type Schema = { parse(v: unknown): Record<string, unknown>; safeParse(v: unknown): { success: boolean } };
const load = async (file: string, name: string): Promise<Schema> =>
	(await import(path.join(SCRATCH, 'src/modules', file)))[name] as Schema;

describe('a declared validity field is in the write DTOs', () => {
	it('create: valid_from is required and kept, valid_to optional, is_active defaults', async () => {
		const create = await load('tariffs/dto/create-tariff.dto.ts', 'CreateTariffSchema');
		expect(create.parse({ label: 'a', validFrom: '2026-01-15' })).toEqual({
			label: 'a',
			validFrom: new Date('2026-01-15'),
			isActive: true,
		});
		expect(create.safeParse({ label: 'a' }).success).toBe(false);
		expect(create.parse({ label: 'a', validFrom: '2026-01-15', validTo: null, isActive: false })).toMatchObject({
			validTo: null,
			isActive: false,
		});
	});

	it('update: each can be sent alone, and an omitted one is left as it is', async () => {
		const update = await load('tariffs/dto/update-tariff.dto.ts', 'UpdateTariffSchema');
		expect(update.parse({ validTo: '2026-06-30' })).toEqual({ validTo: new Date('2026-06-30') });
		expect(update.parse({ isActive: false })).toEqual({ isActive: false });
		expect(update.parse({})).toEqual({});
	});

	it("a default follows every other field's rule: `required` must be sent, `nullable: false` may be left to the database", async () => {
		const create = await load('permits/dto/create-permit.dto.ts', 'CreatePermitSchema');
		expect(create.safeParse({}).success).toBe(false);
		expect(create.parse({ validFrom: '2026-01-15T10:00:00Z' })).toEqual({ validFrom: new Date('2026-01-15T10:00:00Z') });
	});
});
