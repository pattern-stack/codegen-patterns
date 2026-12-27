/**
 * The generated half of the same-rows guard (SYNC-0): `test/fixtures/sync` through the real CLI, and what it emitted,
 * loaded. So the scope a feed is printed from and the repository it is compared with both come from one YAML, through
 * the generator, and neither is written by hand here.
 *
 * To cover another kind of entity, add its YAML to the fixture and a case to `feed-same-rows`.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';

import type { TableScope } from '../../runtime/base-classes/scope-filters';

const REPO = resolve(import.meta.dir, '../..');
/** Inside the repo, where the emitted imports resolve: its `node_modules`, and its tsconfig's `@shared/*`. */
const SCRATCH = join(REPO, 'test/tmp');

/** What a case asks of a generated repository. */
export interface ListingRepository {
	list(): Promise<{ id: string }[]>;
}

export interface SyncProject {
	/** The generated tables, by their schema export. */
	readonly schema: Readonly<Record<string, PgTable>>;
	/** The manifest's scope of each table, by the same names. */
	readonly scopes: Readonly<Record<string, TableScope<PgTable>>>;
	/** A database opened with the manifest's relations, as the generated repositories take it. */
	database(pool: Pool): NodePgDatabase;
	/** A generated repository by its class name, over that database. */
	repository(name: string, db: NodePgDatabase): ListingRepository;
	/** The statements that create the generated tables. */
	ddl(): Promise<string[]>;
	/** The generated `sync/electric.sql`. */
	readonly electricSql: string;
}

/** Generates the project, loads it, and removes it from disk again. */
export async function generateSyncProject(): Promise<SyncProject> {
	mkdirSync(SCRATCH, { recursive: true });
	const dir = mkdtempSync(join(SCRATCH, 'sync-'));
	try {
		cpSync(join(REPO, 'test/fixtures/sync'), dir, { recursive: true });
		const run = spawnSync('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--cwd', dir], {
			cwd: REPO,
			encoding: 'utf-8',
		});
		if (run.status !== 0) throw new Error(`entity new --all failed (${run.status}):\n${run.stdout}${run.stderr}`);

		const schema = { ...(await import(join(dir, 'src/generated/schema.ts'))) } as Record<string, PgTable>;
		const { SCOPES, relations } = await import(join(dir, 'src/generated/relations.ts'));
		const modules = join(dir, 'src/modules');
		const files = readdirSync(modules, { recursive: true, encoding: 'utf-8' }).filter((f) => f.endsWith('.repository.ts'));
		const classes: Record<string, new (db: NodePgDatabase) => ListingRepository> = {};
		for (const file of files) Object.assign(classes, await import(join(modules, file)));

		return {
			schema,
			scopes: SCOPES,
			electricSql: readFileSync(join(dir, 'src/generated/sync/electric.sql'), 'utf-8'),
			database: (pool) => drizzle({ client: pool, relations }) as NodePgDatabase,
			repository(name, db) {
				const Repository = classes[name];
				if (Repository === undefined) throw new Error(`no '${name}'; generated: ${Object.keys(classes).join(', ')}`);
				return new Repository(db);
			},
			async ddl() {
				const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api-postgres');
				return generateMigration(await generateDrizzleJson({}), await generateDrizzleJson(schema));
			},
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
