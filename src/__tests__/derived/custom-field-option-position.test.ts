/**
 * An option of a custom field may be created without a `position`: the server gives it the next one (FIELDS-1). The column
 * stays NOT NULL. Here: what the generated create DTO takes, and which repository is told to number it. That the numbers
 * are right, two at once included, is `test/scaffold/tests/custom-field-values-http.test.ts`, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';

import { exampleDefinitions } from '../_custom-fields';
import { evaluate } from './_evaluate';
import { renderAllBackendFiles } from './_render';

const files = renderAllBackendFiles(
	{
		entities: exampleDefinitions((docs) => (docs.warehouse.fields.position = { type: 'integer', required: true })) as never,
		junctions: [],
	},
	['customer', 'warehouse', 'field_definition', 'field_option'],
);

const schema = async (folder: string, name: string, kind: 'create' | 'update', exported: string): Promise<z.ZodType> =>
	(await evaluate(files, `src/modules/${folder}/dto/${kind}-${name}.dto.ts`))[exported] as z.ZodType;

const createOption = () => schema('field-options', 'field-option', 'create', 'CreateFieldOptionSchema');
const body = { fieldId: '00000000-0000-4000-8000-000000000001', label: 'Food', key: 'food' };
const required = (of: z.ZodType) => (z.toJSONSchema(of, { io: 'input', unrepresentable: 'any' }) as { required?: string[] }).required ?? [];
const described = (of: z.ZodType) => (z.toJSONSchema(of, { io: 'input', unrepresentable: 'any' }) as any).properties.position.description;

describe("an option's create", () => {
	test('takes a body without a position, and one with a position', async () => {
		const create = await createOption();
		expect(create.safeParse(body).success).toBe(true);
		expect(create.parse({ ...body, position: 7 })).toMatchObject({ position: 7 });
	});

	test('refuses a null and a text', async () => {
		const create = await createOption();
		expect(create.safeParse({ ...body, position: null }).success).toBe(false);
		expect(create.safeParse({ ...body, position: '1' }).success).toBe(false);
	});

	test('does not list it as required, says what leaving it out does, and prefills none', async () => {
		const create = await createOption();
		expect(required(create)).not.toContain('position');
		expect(required(create)).toContain('key');
		expect(described(create)).toBe("Its place among the field's options. Left out: after the last one.");
		expect((create.meta() as { example: object }).example).not.toHaveProperty('position');
	});

	test('its update is as any other', async () => {
		const update = await schema('field-options', 'field-option', 'update', 'UpdateFieldOptionSchema');
		expect(update.safeParse({}).success).toBe(true);
		expect(update.safeParse({ position: null }).success).toBe(false);
		expect(described(update)).toBeUndefined();
	});
});

describe('any other entity', () => {
	test('keeps a required column of the same name', async () => {
		const create = await schema('warehouses', 'warehouse', 'create', 'CreateWarehouseSchema');
		expect(required(create)).toContain('position');
	});

	test('only the options repository numbers it', () => {
		const numbering = [...files].filter(([path, text]) => path.endsWith('.repository.ts') && text.includes('numbered:'));
		expect(numbering.map(([path]) => path)).toEqual(['src/modules/field-options/field-option.repository.ts']);
		expect(numbering[0]![1]).toContain("numbered: { key: 'position', within: 'fieldId', owner: field_definitions },");
	});
});
