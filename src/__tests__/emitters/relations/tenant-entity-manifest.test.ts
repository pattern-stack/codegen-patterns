/**
 * The gate of TEN-2: in every fixture set, the entity a tenant column points at has a tenant's scope in the printed manifest, which is
 * what the relations, the repositories and the feeds read. The sets are found on disk, so one added tomorrow is asked too.
 *
 * Which entity that is, this file works out itself from the YAML, wider than `tenantEntityOf` does: any key over any tenant column.
 * Asking the derivation would let one that misses an entity pass.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { parse } from 'yaml';

import { scopeConstName } from '../../../emitters/relations';
import { buildRelationsManifestFromContext } from '../../../emitters/relations/emit-manifest';
import { loadRelationsEmitContext, type RelationsConfigInput } from '../../../emitters/relations/load-context';

const ROOT = resolve(import.meta.dir, '../../../..');
const IDENTITY = 'examples/identity/definitions/entities/identity';

type Yaml = Record<string, any>;
interface FixtureSet {
	readonly name: string;
	/** Folders whose entity files are one app's. */
	readonly folders: readonly string[];
	readonly config: Yaml;
}

const entityFiles = (folder: string): string[] => readdirSync(join(ROOT, folder)).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(folder, f));
/** A file's entity, or nothing: some folders hold configs, junctions and files that are wrong on purpose. */
function entityIn(file: string): Yaml | null {
	try {
		const doc = parse(readFileSync(join(ROOT, file), 'utf8')) as Yaml | null;
		return doc?.entity?.name && doc.entity.plural ? doc : null;
	} catch {
		return null;
	}
}
const definitionsOf = (folders: readonly string[]): Yaml[] => folders.flatMap(entityFiles).flatMap((f) => entityIn(f) ?? []);

/** The config of the app a folder belongs to: the nearest `codegen.config.yaml` above it. None is the defaults. */
function configOf(folder: string): Yaml {
	for (let dir = folder; dir !== '.'; dir = dirname(dir)) {
		const file = join(ROOT, dir, 'codegen.config.yaml');
		if (existsSync(file)) return (parse(readFileSync(file, 'utf8')) as Yaml | null) ?? {};
	}
	return {};
}

function foldersUnder(dir: string): string[] {
	const here = readdirSync(join(ROOT, dir), { withFileTypes: true });
	const below = here.filter((e) => e.isDirectory() && !/^(node_modules|\..*)$/.test(e.name)).flatMap((e) => foldersUnder(join(dir, e.name)));
	return here.some((e) => e.isFile() && entityFiles(dir).includes(join(dir, e.name)) && entityIn(join(dir, e.name)) !== null) ? [dir, ...below] : below;
}

const alone: FixtureSet[] = ['test', 'examples', 'src/studio/demo', 'tools/studio/src/__tests__/fixtures']
	.flatMap(foldersUnder)
	.map((folder) => ({ name: folder, folders: [folder], config: configOf(folder) }));
/** What `subsystem install identity` makes of an app: its entities beside the app's own, and the workspace as the tenant column. */
const withIdentity: FixtureSet[] = ['test/smoke/fixtures-hono-requester', 'test/smoke/fixtures-pattern-stack'].map((folder) => ({
	name: `${folder} and identity`,
	folders: [folder, IDENTITY],
	config: { tenancy: { column: 'workspace_id' } },
}));

const tableOf = ({ entity }: Yaml, prefix: string): string => entity.table ?? `${entity.table_prefix ?? prefix}${entity.plural}`;

/** The entities any key over any of the set's tenant columns points at, by their table's export. */
function pointedAt({ folders, config }: FixtureSet): string[] {
	const docs = definitionsOf(folders);
	const columns = new Set(docs.flatMap((d) => (d.tenant_scoped ? [d.tenant_scoped.column ?? config.tenancy?.column ?? 'tenant_id'] : [])));
	const targets = docs.flatMap((d) => [
		...Object.values<Yaml>(d.relationships ?? {}).flatMap((r) =>
			['belongs_to', 'part_of'].includes(r?.type) && columns.has(r.foreign_key) ? docs.filter((t) => t.entity.name === r.target) : [],
		),
		...Object.entries<Yaml>(d.fields ?? {}).flatMap(([column, f]) =>
			f?.foreign_key && columns.has(column) ? docs.filter((t) => tableOf(t, config.tables?.prefix ?? '') === f.foreign_key.split('.')[0]) : [],
		),
	]);
	return [...new Set(targets.map((t) => t.entity.plural as string))];
}

const scratch = mkdtempSync(join(tmpdir(), 'tenant-entity-manifest-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function manifestOf({ name, folders, config }: FixtureSet): string {
	const entitiesDir = join(scratch, name.replace(/\W+/g, '-'));
	mkdirSync(entitiesDir, { recursive: true });
	for (const file of folders.flatMap(entityFiles)) if (entityIn(file) !== null) writeFileSync(join(entitiesDir, basename(file)), readFileSync(join(ROOT, file)));
	const { ctx } = loadRelationsEmitContext(scratch, config as RelationsConfigInput, { entitiesDir, junctionsDir: join(scratch, 'none') });
	return buildRelationsManifestFromContext(ctx).content;
}

const asked = [...alone, ...withIdentity].map((set) => ({ set, plurals: pointedAt(set) })).filter(({ plurals }) => plurals.length > 0);

describe("the entity a tenant column points at has a tenant's scope in the printed manifest (TEN-2)", () => {
	test('some sets have one: the baseline, and identity beside an app', () => {
		expect(asked.map(({ set }) => set.name)).toEqual(expect.arrayContaining(['test/fixtures/entities', ...withIdentity.map((s) => s.name)]));
	});

	test.each(asked.map(({ set, plurals }) => [set.name, set, plurals] as const))('%s', (_name, set, plurals) => {
		const manifest = manifestOf(set);
		const open = plurals.filter((plural) => !manifest.includes(`const ${scopeConstName(plural)} = tableScope(schema.${plural}, { tenantScoped: true, tenantColumn: '`));
		expect(open.map((plural) => `every tenant reads '${plural}'`)).toEqual([]);
	});
});
