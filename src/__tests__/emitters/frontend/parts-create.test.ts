/** PART-4 step 5: the browser's create of an owner takes its parts, and only that. */
import { describe, expect, it } from 'bun:test';
import { resolve } from 'node:path';

import { loadTree } from './_tree';

const GOLDEN = resolve(import.meta.dir, '../../../../test/frontend-golden');
const config = { frontend: { auth: { function: null }, sync: { mode: 'electric' as const } } };
const { files } = loadTree(GOLDEN, config);
const file = (path: string): string => files.get(path)!;

describe('the api client of an owner with parts', () => {
	const api = file('api/receipt.ts');

	it('types the create with a list per part, less the owner key', () => {
		expect(api).toContain(
			"export type ReceiptCreateInput = RuntimeInputOf<Receipt, 'merchant' | 'boughtAt'> & {\n\tlines?: RuntimeInputOf<ReceiptLine, 'description' | 'usedAt'>[];\n\tnotes?: RuntimeInputOf<ReceiptNote, 'body'>[];\n};",
		);
		expect(api).toContain("export type ReceiptUpdateInput = RuntimeInputOf<Receipt, 'merchant' | 'boughtAt'>;");
	});

	it('types the answer with the lists, and reads the dates inside them', () => {
		expect(api).toContain('create: (data: ReceiptCreateInput): Promise<Receipt & { lines: ReceiptLine[]; notes: ReceiptNote[] }> =>');
		expect(api).toContain(
			"request<Receipt & { lines: ReceiptLine[]; notes: ReceiptNote[] }>('POST', '/receipts', data, CREATE_DATES, ['lines', 'notes']),",
		);
		expect(api).toMatch(/const CREATE_DATES: RuntimeDatePaths = \[\n\t\['boughtAt'\],\n\t\['lines', '\*', 'usedAt'\],\n\];/);
		// An update answers with the row alone.
		expect(api).toMatch(/const ROW_DATES: RuntimeDatePaths = \[\n\t\['boughtAt'\],\n\];/);
	});

	it('takes the query props off the rows of a list', () => {
		expect(file('api/client.ts')).toContain('JSON.stringify(columnsOf(body, lists))');
	});
});

describe('the hooks of an owner with parts', () => {
	const hooks = file('entities/receipt.ts');

	it('takes the lists off the answer, writes the rows of a part read over REST, and asks every part’s lists again', () => {
		expect(hooks).toContain("import { ofSession, savedWithParts } from '../session-holders';");
		expect(hooks).toContain("import { receiptLineCollection } from '../collections/receipt-line';");
		expect(hooks).not.toContain('receiptNoteCollection');
		expect(hooks).toContain(
			'api: { ...receiptApi, create: (data: ReceiptCreateInput) => savedWithParts(receiptApi.create(data), {\n\t\tlines: { lists: receiptLineKeys.lists(), collection: receiptLineCollection },\n\t\tnotes: { lists: receiptNoteKeys.lists() },\n\t}) },',
		);
	});

	it('leaves the hooks of an entity whose create takes no parts as they were', () => {
		expect(file('entities/receipt-line.ts')).not.toContain('savedWithParts');
		expect(file('entities/receipt-line.ts')).toContain('api: receiptLineApi,');
	});

	it('hands a live owner’s api to the factory with the create of its own', () => {
		const live = loadTree(GOLDEN, config, { receipt: (yaml) => yaml.replace('sync: api', 'sync: electric'), receipt_line: (yaml) => yaml.replace('sync: api', 'sync: electric') });
		const made = live.files.get('entities/receipt.ts')!;
		expect(made).toContain('savedWithParts(receiptApi.create(data), {');
		expect(made).not.toContain('receiptLineCollection');
	});
});
