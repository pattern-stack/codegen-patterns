/**
 * FIELDS-2: the two tables of an entity's custom field values are written in one place, `CustomFieldStore`, and every
 * statement there names the tenant beside the record. A write anywhere else would skip the look-up in the record's tenant,
 * and one without the tenant would lean on the keys alone.
 *
 * Read from the source, over the shipped runtime, the templates, and what they generate for a customer (the baseline).
 */
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '../../..');
const STORE = 'runtime/base-classes/custom-fields.ts';
const text = (file: string) =>
	readFileSync(join(REPO, file), 'utf8')
		.split('\n')
		.map((line) => (/^\s*(\*|\/\/|\/\*)/.test(line) ? '' : line))
		.join('\n');
const filesUnder = (dir: string, ending: RegExp) =>
	(readdirSync(join(REPO, dir), { recursive: true }) as string[]).filter((f) => ending.test(f)).map((f) => `${dir}/${f}`);

/** Each `on.insert(…)`, `.update(…)` and `.delete(…)` of the store, to the end of its statement. */
const statements = [...text(STORE).matchAll(/\bon\s*\.(insert|update|delete)\((\w+)\)[\s\S]*?;\n/g)].map((m) => ({ verb: m[1]!, table: m[2]!, body: m[0] }));
const writes = [...text(STORE).matchAll(/\.(insert|update|delete)\((values|choices)\)/g)];

describe('the store of custom field values', () => {
	it('has two inserts and two deletes, and this test sees each of them', () => {
		expect(writes.map((m) => `${m[1]} ${m[2]}`).sort()).toEqual(['delete choices', 'delete values', 'insert choices', 'insert values']);
	});

	it('names the record and its tenant in every one', () => {
		// `mine` and `row` are the one place each says both.
		const source = text(STORE);
		expect(source).toMatch(/const mine = .*recordId.*record\.tenant/);
		expect(source).toMatch(/const row = \{ \[recordId\]: id, .*\[record\.tenant\]: tenant/);
		expect(source.match(/on\.delete\((values|choices)\)\.where\(and\(mine\(\1\), /g)).toHaveLength(2);
		expect(source.match(/=> \(\{ \.\.\.row, fieldId/g)).toHaveLength(2);
		expect(statements.length).toBeGreaterThan(0);
	});
});

describe('nobody else', () => {
	it('names the two tables, in the runtime and the templates', () => {
		const named = [...filesUnder('runtime', /\.ts$/), ...filesUnder('templates', /\.(t|m?js)$/)].filter((f) => /(?<!eav)_field_(values|choices)\b/.test(text(f)));
		expect(named).toEqual([]);
	});

	it('names them in what is generated, but the file that declares them, the one that hands them to the store, and the check of their keys', () => {
		const named = filesUnder('test/baseline/packages/api/src', /\.ts$/).filter((f) => /customer_field_(values|choices)\b/.test(text(f)));
		expect(named.map((f) => f.split('/').at(-1)).sort()).toEqual(['customer.custom-fields.ts', 'customer.field-values.ts', 'database-steps.ts']);
		// The last asks the catalog which keys and columns the tables have (DATABASE-1), never the tables for a row.
		const steps = text('test/baseline/packages/api/src/generated/database-steps.ts').split('\n').filter((line) => /customer_field_/.test(line));
		expect(steps.length).toBeGreaterThan(0);
		expect(steps.filter((line) => !/ FROM pg_(constraint|attribute) /.test(line) || /\b(FROM|INTO|UPDATE|JOIN)\s+\W*customer_field_/i.test(line))).toEqual([]);
	});
});
