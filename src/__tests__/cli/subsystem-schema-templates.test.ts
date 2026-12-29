/**
 * A vendored app's subsystem tables must be the ones the runtime is written against. Most runtime schema files are
 * copied into the app as they are. A few are printed by a template instead, and such a template is a second
 * declaration of the same tables: this holds the two together, in both directions.
 *
 * The templates are found by looking, so a new one is compared without a change here. Of the subsystems with a table
 * and no template: `bridge` and `cache` are copied, byte for byte, by the install, and `jobs` imports its tables from
 * `@pattern-stack/jobs`. Those have no second declaration to compare.
 *
 * `tenant_id` is the one difference a template may make: it may leave the column out under `multi_tenant: false`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ejs from 'ejs';
import { is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, PgTable } from 'drizzle-orm/pg-core';
import { backendFileFilter } from '../../cli/commands/subsystem.js';
import { SUBSYSTEM_TABLES, SUBSYSTEMS_WITH_TABLES, vendoredLeafFile } from '../../cli/shared/subsystem-tables.js';

const REPO = path.resolve(import.meta.dir, '../../..');
const TEMPLATES = path.join(REPO, 'templates/subsystem');

/** `<subsystem>/<file>.ts` of every subsystem template that declares a table. */
const templated = fs
	.readdirSync(TEMPLATES, { recursive: true, encoding: 'utf8' })
	.filter((f) => f.endsWith('.ejs.t') && fs.readFileSync(path.join(TEMPLATES, f), 'utf8').includes('pgTable('))
	.map((f) => f.replace(/\.ejs\.t$/, '.ts'));

const dialect = new PgDialect();
const text = (value: unknown): string => {
	if (value === undefined) return '';
	if (is(value, SQL)) return dialect.sqlToQuery(value).sql;
	return JSON.stringify(value);
};
const column = (c: unknown): string => (c && typeof c === 'object' && 'name' in c ? String(c.name) : text(c));

/** Everything a migration is written from, for each table the module exports, by SQL name. */
function declarations(module: Record<string, unknown>) {
	const tables: Record<string, Record<string, unknown>> = {};
	for (const exported of Object.values(module)) {
		if (!is(exported, PgTable)) continue;
		const table = getTableConfig(exported);
		tables[table.name] = {
			columns: table.columns
				.map((c) =>
					[c.name, c.getSQLType(), c.notNull, c.primary, c.isUnique, c.hasDefault, text(c.default), c.enumValues?.join('|')].join(' '),
				)
				.sort(),
			indexes: table.indexes
				.map(({ config: i }) => [i.name, i.unique, i.method, i.columns.map(column).join(','), text(i.where)].join(' '))
				.sort(),
			uniques: table.uniqueConstraints
				.map((u) => [u.getName(), u.columns.map(column).join(','), u.nullsNotDistinct].join(' '))
				.sort(),
			checks: table.checks.map((c) => `${c.name} ${text(c.value)}`).sort(),
			primaryKeys: table.primaryKeys.map((k) => k.columns.map(column).join(',')).sort(),
			foreignKeys: table.foreignKeys
				.map((f) => {
					const r = f.reference();
					return [
						r.columns.map(column).join(','),
						getTableConfig(r.foreignTable).name,
						r.foreignColumns.map(column).join(','),
						f.onDelete,
						f.onUpdate,
					].join(' ');
				})
				.sort(),
		};
	}
	return tables;
}

let dir: string;
beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsystem-templates-'));
	fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The module a `subsystem install` would write from the template. */
async function installed(leaf: string, multiTenant: boolean): Promise<Record<string, unknown>> {
	const template = fs.readFileSync(path.join(TEMPLATES, leaf.replace(/\.ts$/, '.ejs.t')), 'utf8');
	const body = template.replace(/^---\n[\s\S]*?\n---\n/, '');
	// A directory of its own: Bun doesn't find a file added to a directory it has already imported from.
	// As installed: `<shared>/subsystems/<name>/`, with the file its CHECKs come from two folders up.
	const app = fs.mkdtempSync(path.join(dir, 'app-'));
	const file = path.join(app, 'subsystems', leaf);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.copyFileSync(path.join(REPO, 'runtime/choice-check.ts'), path.join(app, 'choice-check.ts'));
	fs.writeFileSync(file, ejs.render(body, { multiTenant, generatedBanner: '' }));
	return import(file);
}

const withoutTenant = (tables: ReturnType<typeof declarations>) =>
	Object.fromEntries(
		Object.entries(tables).map(([name, t]) => [
			name,
			{ ...t, columns: (t['columns'] as string[]).filter((c) => !c.startsWith('tenant_id ')) },
		]),
	);

describe('a subsystem schema template declares what the runtime schema declares', () => {
	test('the templates are found', () => {
		expect(templated).toContain('events/domain-events.schema.ts');
	});

	for (const leaf of templated) {
		for (const multiTenant of [true, false]) {
			test(`${leaf}, multi_tenant ${multiTenant}`, async () => {
				const runtime = declarations(await import(path.join(REPO, 'runtime/subsystems', leaf)));
				const app = declarations(await installed(leaf, multiTenant));
				expect(Object.keys(runtime).length).toBeGreaterThan(0);
				if (multiTenant) expect(app).toEqual(runtime);
				else expect(withoutTenant(app)).toEqual(withoutTenant(runtime));
			});
		}
	}

	test('every vendored table file is printed by a template or copied, one of the two', () => {
		for (const name of SUBSYSTEMS_WITH_TABLES) {
			const leaf = vendoredLeafFile(name);
			if (leaf === null) {
				expect(SUBSYSTEM_TABLES[name]?.leaf).toHaveProperty('package');
				continue;
			}
			const copied = backendFileFilter('drizzle', name)(path.basename(leaf));
			expect(`${leaf}: templated ${templated.includes(leaf)}, copied ${copied}`).toBe(
				`${leaf}: templated ${!copied}, copied ${copied}`,
			);
		}
		for (const leaf of templated) expect(SUBSYSTEMS_WITH_TABLES.map(vendoredLeafFile)).toContain(leaf);
	});
});
