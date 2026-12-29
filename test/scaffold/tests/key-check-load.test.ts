/**
 * KEY-1, "Loading many rows" in the author guide: onto tables nobody has analyzed, the check of a foreign key can read a whole
 * tenant's rows for every row it checks. `ANALYZE` of the parents after the first few thousand rows ends it.
 *
 * Two causes, and a case for each:
 * - A KEPT PLAN. While the parent is small, any index that starts with the tenant ties with the right one. Postgres keeps the
 *   plan of about the 6th check for as long as the connection lives, and the parent grows.
 * - A WRONG GUESS. A `match:` key looks its parent up by three columns. With an index of the author's on the matched column,
 *   Postgres without statistics takes "this customer's orders" for one row, however large the parent is.
 *
 * The cases count the rows the last batch's checks read, which does not depend on how busy the machine is. The time limit is a
 * backstop. The tables are copies of the generated ones, indexes and keys included, in a schema of their own that autovacuum
 * leaves alone: the suite's own tables may have been analyzed by an earlier test.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Client as PgClient } from 'pg';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const SCHEMA = 'key_check_load';
const TABLES = ['customers', 'orders', 'papers', 'paper_sections', 'paper_lines'];
const BATCHES = 8;
const PARENTS = 1000;

let client: PgClient;
const rows = async (statement: string): Promise<any[]> => (await client.query(statement)).rows;

// A connection and tables of its own for every case: what is measured is what one connection remembers.
beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { Client } = await import('pg');
  const { scaffoldDatabaseUrl } = await import('../harness-env');
  client = new Client({ connectionString: scaffoldDatabaseUrl() });
  await client.connect();
  const keys = await rows(
    `SELECT conrelid::regclass::text AS on, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE contype = 'f' AND conrelid::regclass::text = ANY ('{${TABLES}}') AND confrelid::regclass::text = ANY ('{${TABLES}}')`,
  );
  expect(keys.map((k) => k.conname).sort()).toEqual([
    'orders_customer_fk',
    'paper_lines_paper_fk',
    'paper_lines_section_paper_id_tenant_id_fk',
    'paper_sections_paper_fk',
  ]);
  await rows(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await rows(`CREATE SCHEMA ${SCHEMA}`);
  for (const table of TABLES) {
    await rows(`CREATE TABLE ${SCHEMA}.${table} (LIKE public.${table} INCLUDING ALL)`);
    await rows(`ALTER TABLE ${SCHEMA}.${table} SET (autovacuum_enabled = false)`);
  }
  // From here on every name is the copy's, the ones in the keys' definitions included.
  await rows(`SET search_path TO ${SCHEMA}`);
  for (const key of keys) await rows(`ALTER TABLE ${key.on} ADD CONSTRAINT ${key.conname} ${key.def}`);
  await rows(`SET statement_timeout = '20s'`);
}, 60_000);

afterEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await client.end();
});

/** A batch of a table's rows from number `from`; `i` in a value is the row's number. Every id is made from its number. */
const load = (table: string, from: number, values: Record<string, string>) =>
  rows(
    `INSERT INTO ${table} (id, tenant_id, ${Object.keys(values).join(', ')})
     SELECT md5('${table}' || i)::uuid, '${TENANT}', ${Object.values(values).join(', ')} FROM generate_series(${from}, ${from + PARENTS - 1}) i`,
  );
/** A reference to the row of `table` with this row's own number: each batch's children point at that batch's parents. */
const sameOf = (table: string) => `md5('${table}' || i)::uuid`;

/** How many rows of `table` were read so far, over every index and the table itself, and through what. */
async function readsOf(table: string): Promise<{ read: number; through: string }> {
  await rows('SELECT pg_stat_force_next_flush()');
  await rows('SELECT pg_stat_clear_snapshot()');
  const found = await rows(
    `SELECT pg_get_indexdef(indexrelid) AS through, idx_tup_read AS read FROM pg_stat_user_indexes WHERE relid = '${table}'::regclass
     UNION ALL SELECT 'the whole table', seq_tup_read FROM pg_stat_user_tables WHERE relid = '${table}'::regclass`,
  );
  const used = found.map((r) => ({ through: String(r.through), read: Number(r.read) })).filter((r) => r.read > 0);
  return { read: used.reduce((sum, r) => sum + r.read, 0), through: used.map((r) => `${r.read} rows: ${r.through}`).join('\n') };
}

interface Case {
  batch(from: number): Promise<unknown>;
  /** The parents, each with how many checks of a key onto it a batch makes. */
  checks: Record<string, number>;
}

/** Load every batch; how many rows of each parent one check of the LAST batch read, and through what. */
async function rowsPerCheck({ batch, checks }: Case, analyzeAfterFirst: boolean) {
  const parents = Object.keys(checks);
  const before: Record<string, number> = {};
  for (let b = 0; b < BATCHES; b++) {
    if (b === BATCHES - 1) for (const table of parents) before[table] = (await readsOf(table)).read;
    await batch(b * PARENTS + 1);
    if (b === 0 && analyzeAfterFirst) for (const table of parents) await rows(`ANALYZE ${table}`);
  }
  const out: Record<string, { each: number; through: string }> = {};
  for (const table of parents) {
    const { read, through } = await readsOf(table);
    out[table] = { each: (read - before[table]!) / checks[table]!, through };
  }
  return out;
}

const keptPlan: Case = {
  // `customers` has every kind of index that starts with the tenant: the tenant's own, a per-tenant unique, an `indexes:` entry.
  batch: async (from) => {
    await load('customers', from, { name: `'c'`, code: `'c' || i`, status: `'open'` });
    await load('orders', from, { name: `'o'`, customer_id: sameOf('customers') });
  },
  checks: { customers: PARENTS },
};
const wrongGuess: Case = {
  // Every section and line is of one paper, and `paper_sections` has an index on (tenant_id, paper_id).
  batch: async (from) => {
    const paper_id = `md5('papers1')::uuid`;
    if (from === 1) await load('papers', from, { name: `'p'` });
    await load('paper_sections', from, { name: `'s'`, paper_id });
    await load('paper_lines', from, { text: `'l'`, paper_id, section_id: sameOf('paper_sections') });
  },
  checks: { paper_sections: PARENTS },
};
const nested: Case = {
  // Three levels, and a paper is reached by two keys, the section's and the line's.
  batch: async (from) => {
    const paper_id = sameOf('papers');
    await load('papers', from, { name: `'p'` });
    await load('paper_sections', from, { name: `'s'`, paper_id });
    await load('paper_lines', from, { text: `'l'`, paper_id, section_id: sameOf('paper_sections') });
  },
  checks: { papers: 2 * PARENTS, paper_sections: PARENTS },
};

d('loading many rows, onto tables nobody has analyzed', () => {
  for (const [name, what] of [['a kept plan', keptPlan], ['a wrong guess', wrongGuess], ['nested parents', nested]] as const) {
    test(`${name}: with ANALYZE after the first batch, a check reads about one row`, async () => {
      for (const [table, { each, through }] of Object.entries(await rowsPerCheck(what, true))) {
        expect(each, `a check of a key onto ${table} read ${each} rows; in all:\n${through}`).toBeLessThanOrEqual(2);
        expect(each, `nothing was read from ${table}: the checks were not counted`).toBeGreaterThanOrEqual(1);
      }
    }, 60_000);
  }

  // The trap itself. Nothing of ours breaks when one of these fails.
  for (const [name, what] of [['a kept plan', keptPlan], ['a wrong guess', wrongGuess]] as const) {
    test(`${name}: without it, a check reads a good part of the tenant`, async () => {
      for (const [table, { each, through }] of Object.entries(await rowsPerCheck(what, false))) {
        expect(
          each,
          `Postgres has got better: without ANALYZE a check of a key onto ${table} read only ${each} rows. ` +
            `Take "Loading many rows" out of the author guide, and this case with it, once every supported version does. In all:\n${through}`,
        ).toBeGreaterThan(100);
      }
    }, 60_000);
  }
});
