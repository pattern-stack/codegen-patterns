/**
 * A field's `description:` and a decimal's range are one description in the write DTOs: the author's text, then the
 * range's sentence. A schema keeps one, so the second used to take the first's place.
 *
 * The generated DTOs are loaded and read with the conversion the API document and MCP use (`z.toJSONSchema`).
 */

import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { inputJsonSchema } from '../../../runtime/shared/openapi/registry';
import type { EntityDefinitionInput } from '../../derived/api/entity';
import { renderAllBackendFiles } from '../derived/_render';

const def = (d: Record<string, unknown>): EntityDefinitionInput => d as unknown as EntityDefinitionInput;

const receipt = def({
	entity: { name: 'receipt', plural: 'receipts' },
	discriminator: 'kind',
	fields: {
		kind: { type: 'enum', choices: ['refund', 'purchase'], required: true },
		amount: { type: 'decimal', min: 0, required: true, description: 'The whole receipt, tax included' },
		tip: { type: 'decimal', max: 50, nullable: true, description: 'What was added at the table.' },
		rounding: { type: 'decimal', min: -1, max: 1, description: 'Kept by the till (see "cash.")' },
		tax: { type: 'decimal', min: 0, nullable: true },
		lines: { type: 'integer', min: 1, description: 'How many lines it has.' },
	},
});
const refund = def({
	entity: { name: 'refund', plural: 'refunds' },
	inherits: 'receipt',
	fields: { share: { type: 'decimal', min: 0, max: 1, nullable: true, description: 'How much came back?' } },
});

/** What each field of a write says, after the range's sentence is joined to the author's text. */
const SAID = {
	amount: 'The whole receipt, tax included. A number of at least 0.',
	tip: 'What was added at the table. A number of at most 50.',
	rounding: 'Kept by the till (see "cash.") A number from -1 to 1.',
	tax: 'A number of at least 0.',
	lines: 'How many lines it has.',
};

const REPO = path.resolve(import.meta.dir, '../../..');
// Inside the repo's node_modules, so the generated files' bare `zod` import resolves.
const SCRATCH = fs.mkdtempSync(path.join(REPO, 'node_modules', '.cache-range-dto-'));
afterAll(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

for (const [rel, text] of renderAllBackendFiles({ entities: [receipt, refund], junctions: [] }, ['receipt', 'refund'])) {
	if (!rel.includes('/dto/')) continue;
	fs.mkdirSync(path.dirname(path.join(SCRATCH, rel)), { recursive: true });
	fs.writeFileSync(path.join(SCRATCH, rel), text);
}

type Json = { description?: string; anyOf?: Json[]; minimum?: number };
const properties = async (file: string, name: string, target: 'openapi-3.0' | 'draft-2020-12'): Promise<Record<string, Json>> => {
	const schema = (await import(path.join(SCRATCH, 'src/modules', file)))[name] as z.ZodType;
	return inputJsonSchema(schema, target).properties as Record<string, Json>;
};
/** Every description a property carries, its own and those of the shapes it may take. */
const descriptions = (property: Json): string[] => [
	...(property.description === undefined ? [] : [property.description]),
	...(property.anyOf ?? []).flatMap(descriptions),
];

describe.each(['openapi-3.0', 'draft-2020-12'] as const)('a ranged field with a description (%s)', (target) => {
	it.each([
		['receipts/dto/create-receipt.dto.ts', 'CreateReceiptSchema'],
		['receipts/dto/update-receipt.dto.ts', 'UpdateReceiptSchema'],
		['refunds/dto/create-refund.dto.ts', 'CreateRefundSchema'],
		['refunds/dto/update-refund.dto.ts', 'UpdateRefundSchema'],
	])('%s says both, once', async (file, name) => {
		const props = await properties(file, name, target);
		const own = file.startsWith('refunds/') ? { ...SAID, share: 'How much came back? A number from 0 to 1.' } : SAID;
		for (const [field, said] of Object.entries(own)) expect({ field, said: descriptions(props[field]!) }).toEqual({ field, said: [said] });
		// An integer says its range as JSON Schema does.
		expect([props.lines!, ...(props.lines!.anyOf ?? [])].map((shape) => shape.minimum)).toContain(1);
	});

	it('the output says what the author wrote: a read is not checked against the range', async () => {
		const props = await properties('receipts/dto/receipt-output.dto.ts', 'ReceiptOutputSchema', target);
		expect(descriptions(props.amount!)).toEqual(['The whole receipt, tax included']);
		expect(descriptions(props.tax!)).toEqual([]);
	});
});
