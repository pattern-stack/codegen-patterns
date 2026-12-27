/**
 * A link is an entity (PART-3), and one of its ends has custom fields (FIELDS-1): the two generate together and compile.
 * The value tables hang on the same `unique(id, tenant)` an owned link's key does, and the options of a definition are a
 * part like the owned link, so each could trip the other.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { grantEverything } from '../../../test/_grant-everything';
import { exampleDocuments } from '../_custom-fields';
import { runPinned } from '../_pinned-tools';
import { stringify } from 'yaml';

const REPO = path.resolve(import.meta.dir, '../../..');
setDefaultTimeout(180_000);

const tenant = { tenant_id: { type: 'uuid', required: true } };
const scoped = (name: string, rest: object) => ({ entity: { name, plural: `${name}s` }, tenant_scoped: true, fields: { ...tenant }, ...rest });
const DOCS: Record<string, object> = {
	...exampleDocuments(),
	tag: scoped('tag', { fields: { ...tenant, name: { type: 'string', required: true } } }),
	// Owned by the end with custom fields.
	customer_tag: scoped('customer_tag', {
		relationships: {
			customer: { type: 'part_of', target: 'customer', foreign_key: 'customer_id', inverse: 'tags' },
			tag: { type: 'belongs_to', target: 'tag', foreign_key: 'tag_id' },
		},
		unique_indexes: [{ fields: ['customer_id', 'tag_id'], natural_key: true }],
	}),
	// Nobody's, onto what a custom field of the other end may point at.
	customer_warehouse: scoped('customer_warehouse', {
		fields: { ...tenant, type: { type: 'enum', choices: ['ships_from', 'returns_to'], required: true } },
		relationships: {
			customer: { type: 'belongs_to', target: 'customer', foreign_key: 'customer_id' },
			warehouse: { type: 'belongs_to', target: 'warehouse', foreign_key: 'warehouse_id' },
		},
		unique_indexes: [{ fields: ['customer_id', 'warehouse_id', 'type'], natural_key: true, name: 'customer_warehouses_pair_uniq' }],
	}),
};

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'link-custom-fields-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const codegen = (...args: string[]) => {
	const { status, stdout, stderr } = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), ...args], { cwd: root, encoding: 'utf8' });
	return { status, stdout, out: `${stdout}${stderr}` };
};
const read = (file: string) => fs.readFileSync(path.join(root, 'src', file), 'utf8');
let generated: ReturnType<typeof codegen>;

beforeAll(() => {
	const write = (name: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	};
	write('codegen.config.yaml', 'runtime: vendored\npaths:\n  entities: entities\n  backend_src: src\n');
	for (const [name, doc] of Object.entries(DOCS)) write(`entities/${name}.yaml`, stringify(doc));
	const base = JSON.parse(fs.readFileSync(path.join(REPO, 'test/tsconfig.baseline.json'), 'utf8')) as { compilerOptions: { paths: Record<string, string[]> } };
	const paths = Object.fromEntries(
		Object.entries(base.compilerOptions.paths).map(([name, to]) => [name, name === '@gen/*' ? [`${root}/src/*`] : to.map((t) => path.resolve(REPO, 'test', t))]),
	);
	write('tsconfig.json', JSON.stringify({ compilerOptions: { ...base.compilerOptions, paths }, include: ['src/modules/**/*', 'src/generated/**/*'] }));
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
	grantEverything(root);
	generated = codegen('entity', 'new', '--all', '--force');
});

describe('a link beside custom fields', () => {
	it('generates, with nothing to say about the links', () => {
		expect(`exit ${generated.status}\n${generated.status === 0 ? '' : generated.out}`).toBe('exit 0\n');
		expect(generated.out).not.toMatch(/'customer_(tag|warehouse)' links/);
	});

	it('the value tables, the owned link and the other end hang on the keys of one customer', () => {
		expect(read('modules/customers/customer.custom-fields.ts')).toContain("'customer_field_values'");
		expect(read('modules/customer-tags/customer-tag.entity.ts')).toMatch(/foreignKey\([\s\S]*?columns: \[tCols\.customerId, tCols\.tenantId\]/);
	});

	it('every module and the barrels compile', () => {
		const { code, output } = runPinned('tsc', ['-p', path.join(root, 'tsconfig.json')], { cwd: root });
		expect(`exit ${code}\n${output}`).toBe('exit 0\n');
	});

	it('only the two links are links: an option of a definition is a part of it', () => {
		const { stdout } = codegen('project', 'graph', '--json');
		const { entities } = (JSON.parse(stdout) as { graph: { entities: Record<string, { linkEnds?: string[] | null }> } }).graph;
		expect(Object.fromEntries(Object.entries(entities).filter(([, e]) => e.linkEnds).map(([name, e]) => [name, e.linkEnds!]))).toEqual({
			customer_tag: ['customer', 'tag'],
			customer_warehouse: ['customer', 'warehouse'],
		});
	});
});
