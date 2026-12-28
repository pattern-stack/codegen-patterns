/**
 * UNIQUE-1, step A: an app whose database has rows takes the per-person uniques with no question asked.
 *
 * A rule with `user: false` renders as every rule did before, so it makes the old tables. Taking the word off is the upgrade:
 * each rule is made again with the person last, under the name it had, so drizzle-kit never asks "rename or create", which
 * without a terminal would stop it.
 *
 * Real projects: YAML, `entity new`, the project's own drizzle-kit, a database of their own on the suite's server.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Client as PgClient } from 'pg';
import { grantEverything } from '../../_grant-everything';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const REPO = resolve(import.meta.dir, '../../..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const ANN = '33333333-3333-4333-8333-333333333333';
const BOB = '44444444-4444-4444-8444-444444444444';
const TIMEOUT = 180_000;

let Client: typeof PgClient;
let serverUrl: string;
const opened: { name: string; root: string; client: PgClient }[] = [];

const admin = async (statement: string) => {
  const client = new Client({ connectionString: serverUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
};

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ Client } = await import('pg'));
  serverUrl = (await import('../harness-env')).scaffoldDatabaseUrl();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  for (const { name, root, client } of opened) {
    await client.end();
    await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    rmSync(root, { recursive: true, force: true });
  }
});

/** A project with a database of its own: `write` replaces entity files and generates, `kit` runs its drizzle-kit. */
async function project(name: string) {
  await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  mkdirSync(join(REPO, 'test/tmp'), { recursive: true });
  const root = mkdtempSync(join(REPO, `test/tmp/${name}-`));
  mkdirSync(join(root, 'entities'));
  writeFileSync(
    join(root, 'drizzle.config.ts'),
    `export default { schema: './src/modules/*/*.entity.ts', out: './drizzle', dialect: 'postgresql', dbCredentials: { url: '${url}' } };\n`,
  );
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  opened.push({ name, root, client });

  const run = (command: string, args: string[]) => {
    const r = spawnSync(command, args, { cwd: root, encoding: 'utf8', input: '' });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  return {
    rows: async (statement: string): Promise<any[]> => (await client.query(statement)).rows,
    write(entities: Record<string, object>) {
      for (const [entity, yaml] of Object.entries(entities)) writeFileSync(join(root, 'entities', `${entity}.yaml`), JSON.stringify(yaml));
      writeFileSync(join(root, 'codegen.config.yaml'), 'runtime: vendored\npaths:\n  entities: entities\n');
      grantEverything(root);
      const { status, out } = run('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--force']);
      if (status !== 0) throw new Error(`entity new exited ${status}\n${out}`);
    },
    /** One run with no terminal and no answers given: a question stops it with exit 2, which fails here. */
    kit(...args: string[]): string {
      const { status, out } = run(join(REPO, 'node_modules/.bin/drizzle-kit'), [...args, '--config', 'drizzle.config.ts']);
      if (status !== 0 || /query error|Error during migration/.test(out)) throw new Error(`drizzle-kit ${args.join(' ')} exited ${status}\n${out}`);
      return out;
    },
  };
}
type Project = Awaited<ReturnType<typeof project>>;

/** A `user_tracking` entity of these rules; `user` is the word each rule carries, the old form's `false`. */
const entity = (name: string, tenant: object | boolean, rules: object[], user: { user?: false }) => ({
  entity: { name, plural: `${name}s` },
  ...(tenant === false ? {} : { tenant_scoped: tenant }),
  behaviors: ['user_tracking'],
  fields: { name: { type: 'string', required: true, max_length: 255 } },
  unique_indexes: rules.map((rule) => ({ ...rule, ...user })),
});

/** A tenant that may be empty, where the rule was one constraint and becomes two indexes; a tenant; none. */
const yaml = (user: { user?: false }) => ({
  label: entity('label', { nullable: true }, [{ fields: ['name'], natural_key: true }], user),
  chore: entity('chore', true, [{ fields: ['name'] }], user),
  errand: entity('errand', false, [{ fields: ['name'] }], user),
});
const TABLES = ['chores', 'errands', 'labels'];

const uniques = async (p: Project): Promise<Record<string, string>> =>
  Object.fromEntries(
    (
      await p.rows(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = 'public' AND indexdef LIKE 'CREATE UNIQUE%' AND indexname NOT LIKE '%_pkey' ORDER BY indexname`,
      )
    ).map((r) => [r.indexname, r.indexdef.replace(/^.* USING btree /, '')]),
  );

const insert = (p: Project, table: string, userId: string, tenantId: string | null = TENANT) =>
  p
    .rows(
      table === 'errands'
        ? `INSERT INTO errands (name, user_id) VALUES ('Taxes', '${userId}')`
        : `INSERT INTO ${table} (name, user_id, tenant_id) VALUES ('Taxes', '${userId}', ${tenantId === null ? 'NULL' : `'${tenantId}'`})`,
    )
    .then(
      () => 'made',
      (error: { code?: string }) => error.code,
    );

/** The two ways an app changes its database. */
const WAYS: [string, (p: Project) => void][] = [
  ['push', (p) => void p.kit('push')],
  [
    'generate and migrate',
    (p) => {
      p.kit('generate');
      p.kit('migrate');
    },
  ],
];

d('UNIQUE-1: the upgrade onto tables with rows', () => {
  for (const [way, apply] of WAYS) {
    test(
      `by ${way}: no question, no row lost, every rule under its old name, and a second push finds nothing`,
      async () => {
        const p = await project(`unique_upgrade_${process.pid}_${way.startsWith('push') ? 'push' : 'migrate'}`);
        p.write(yaml({ user: false }));
        apply(p);
        for (const table of TABLES) expect(await insert(p, table, ANN)).toBe('made');
        expect(await insert(p, 'labels', ANN, null)).toBe('made');
        // The old tables: one value for everybody.
        for (const table of TABLES) expect(await insert(p, table, BOB)).toBe('23505');
        const before = await uniques(p);
        expect(before).toEqual({
          chores_tenant_id_name_uniq: '(tenant_id, name) NULLS NOT DISTINCT',
          errands_name_uniq: '(name)',
          labels_tenant_id_name_uniq: '(tenant_id, name) NULLS NOT DISTINCT',
        });

        p.write(yaml({}));
        apply(p);
        const after = await uniques(p);
        for (const name of Object.keys(before)) expect(after[name]).toContain('user_id)');
        expect(after).toMatchObject({
          chores_tenant_id_name_uniq: '(tenant_id, name, user_id)',
          errands_name_uniq: '(name, user_id)',
          labels_tenant_id_name_uniq: '(tenant_id, name, user_id)',
        });
        // The rows of no tenant have their own index now.
        expect(Object.values(after).filter((def) => def.includes('tenant_id IS NULL'))).toHaveLength(1);
        expect(Object.keys(after)).toHaveLength(4);

        for (const attempt of [1, 2]) {
          expect([attempt, p.kit('push')]).toEqual([attempt, expect.stringContaining('No changes detected')]);
        }
        expect(await uniques(p)).toEqual(after);

        for (const table of TABLES) {
          expect(await insert(p, table, BOB)).toBe('made');
          expect(await insert(p, table, ANN)).toBe('23505');
        }
        expect(await insert(p, 'labels', BOB, null)).toBe('made');
        expect(await insert(p, 'labels', ANN, null)).toBe('23505');
        expect(await p.rows('SELECT (SELECT count(*) FROM labels)::int AS labels, (SELECT count(*) FROM chores)::int AS chores')).toEqual([
          { labels: 4, chores: 2 },
        ]);
      },
      TIMEOUT,
    );
  }
});
