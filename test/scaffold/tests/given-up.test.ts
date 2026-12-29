/**
 * A write that Postgres gave up (RETRY-1) on a real database: what is run again, how often, and what runs only once.
 * Every deadlock and serialization failure here is forced by a lock a third connection holds, or raised by a trigger,
 * never hit by luck. A sequence counts the tries, because no rollback takes its numbers back.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { Pool, type PoolClient } from 'pg';

import { testAccess } from '../../../runtime/access/testing';
import { BaseRepository, type BehaviorConfig } from '../../../runtime/base-classes/base-repository';
import { BaseService, type ServiceEventBus, type WrittenRow } from '../../../runtime/base-classes/base-service';
import { inTransaction } from '../../../runtime/base-classes/inheritance';
import { NotFoundError } from '../../../runtime/errors';
import { GivenUpError } from '../../../runtime/given-up';
import { knownErrorAnswer } from '../../../runtime/known-errors';
import { consoleLoggerFactory, getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../runtime/logger';
import type { DrizzleTx } from '../../../runtime/types/drizzle';
import { scaffoldDatabaseUrl } from '../harness-env';
import { d, SHOULD_RUN_SCAFFOLD } from './_skip-guard';

const RULES = ['set null', 'cascade', 'restrict'] as const;
type Rule = (typeof RULES)[number];
const tableName = (rule: Rule) => `given_up_${rule.replace(' ', '_')}`;
const nodes = (rule: Rule) => pgTable(tableName(rule), { id: uuid('id').primaryKey(), name: text('name'), other: uuid('other') });
type Table = ReturnType<typeof nodes>;
type Node = { id: string; name: string | null; other: string | null };

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
/** The advisory lock a delete waits for, once it has its row. */
const MEET = 4_242;

class Nodes extends BaseRepository<Node, Table, never> {
  protected override readonly behaviors: BehaviorConfig = { timestamps: false, softDelete: false, userTracking: false, tenantScoped: false };
  constructor(db: unknown, readonly table: Table) {
    super(db as never);
  }
  upsert(rows: Array<Partial<Node>>, tx?: DrizzleTx) {
    return this.upsertRows(rows, { conflictTarget: ['id'] }, tx);
  }
}

const selfTable = nodes('set null');
/** `other` is a checked reference (REF-2) onto this table, so a row can name itself by its own `id`. */
class SelfNaming extends BaseRepository<Node, Table, never> {
  protected readonly table = selfTable;
  protected override readonly behaviors: BehaviorConfig = {
    timestamps: false,
    softDelete: false,
    userTracking: false,
    tenantScoped: false,
    references: [{ table: selfTable, key: 'other', scope: {} as never }],
  };
  upsertOne(row: Partial<Node>) {
    return this.upsertRow(row, { conflictTarget: ['id'] });
  }
}

/** Every event goes into a table of its own, on the write's transaction. */
const outbox: ServiceEventBus = {
  publishMany: async (events, tx) => {
    for (const event of events) await (tx as unknown as DrizzleTx).execute(sql`INSERT INTO given_up_outbox (type) VALUES (${event.type})`);
  },
};

class NodeService extends BaseService<Nodes, Node> {
  protected override entityName = 'node';
  protected override readonly access = testAccess<string>();
  constructor(repository: Nodes, bus: ServiceEventBus | null = outbox) {
    super(repository);
    this.eventBus = bus;
  }
  protected requireRead(): void {}
  create(input: Partial<Node>, tx?: DrizzleTx) {
    return this.createRow(input, tx);
  }
  update(id: string, input: Partial<Node>) {
    return this.updateRow(id, input);
  }
  delete(id: string) {
    return this.deleteRow(id);
  }
  /** What an app calls: its own callback to `writing`. */
  send(tx: DrizzleTx | undefined, send: (tx: DrizzleTx | undefined) => Promise<void>) {
    return this.writing(tx, send, 'created');
  }
}

let pool: Pool;
let db: ReturnType<typeof drizzle>;
/** A pool whose transactions are repeatable read. */
let strictPool: Pool;
let strict: ReturnType<typeof drizzle>;
let factory: LoggerFactory;
const lines: string[] = [];

const one = async <T = number>(query: string): Promise<T> => Object.values((await pool.query(query)).rows[0] as object)[0] as T;
const rows = (rule: Rule) => pool.query(`SELECT id, other FROM ${tableName(rule)} ORDER BY id`).then((r) => r.rows);
const thrown = (run: Promise<unknown>): Promise<unknown> => run.then(() => null, (err: unknown) => err);
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Waits until `count` backends of this database wait for a lock of the kind. */
async function waiting(type: 'advisory' | 'transactionid', count: number): Promise<void> {
  for (let tries = 0; tries < 500; tries += 1) {
    const found = await one(`SELECT count(*)::int FROM pg_locks WHERE NOT granted AND locktype = '${type}'`);
    if (found >= count) return;
    await pause();
  }
  throw new Error(`nobody waits for a ${type} lock`);
}

async function withClient<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await run(client);
  } finally {
    client.release();
  }
}

/** Two rows that refer to each other, and both deletes made to hold their own row before either goes on. */
async function meet<T>(rule: Rule, remove: (id: string) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
  await pool.query(`INSERT INTO ${tableName(rule)} (id) VALUES ('${A}'), ('${B}')`);
  await pool.query(`UPDATE ${tableName(rule)} SET other = CASE id WHEN '${A}' THEN '${B}'::uuid ELSE '${A}'::uuid END`);
  return withClient(async (holder) => {
    await holder.query(`SELECT pg_advisory_lock(${MEET})`);
    const both = Promise.allSettled([remove(A), remove(B)]);
    await waiting('advisory', 2);
    await holder.query(`SELECT pg_advisory_unlock(${MEET})`);
    return both;
  });
}

/** Every insert into `table` is given up with `code`, after being counted. `times`: only that many of them. */
async function givingUp(table: string, code: '40P01' | '40001', times = 1_000): Promise<() => Promise<number>> {
  await pool.query(`
    DROP SEQUENCE IF EXISTS given_up_tries; CREATE SEQUENCE given_up_tries;
    CREATE OR REPLACE FUNCTION given_up_raise() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('given_up_tries') <= ${times} THEN RAISE EXCEPTION 'given up' USING ERRCODE = '${code}'; END IF;
        RETURN NEW;
      END $$;
    CREATE OR REPLACE TRIGGER given_up_raise BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION given_up_raise();
  `);
  return async () => one(`SELECT CASE WHEN is_called THEN last_value ELSE 0 END::int FROM given_up_tries`);
}

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  factory = getLoggerFactory();
  const note = (m: unknown) => void lines.push(String(m));
  setLoggerFactory(() => ({ debug: note, log: note, warn: note, error: note }));
  pool = new Pool({ connectionString: scaffoldDatabaseUrl() });
  db = drizzle({ client: pool });
  strictPool = new Pool({ connectionString: scaffoldDatabaseUrl(), options: '-c default_transaction_isolation=repeatable\\ read' });
  strict = drizzle({ client: strictPool });
  await pool.query(`
    CREATE OR REPLACE FUNCTION given_up_meet() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(${MEET}); RETURN OLD; END $$;
    DROP TABLE IF EXISTS given_up_outbox; CREATE TABLE given_up_outbox (type text);
  `);
  for (const rule of RULES) {
    const name = tableName(rule);
    // The trigger's name sorts before Postgres's own (`RI_ConstraintTrigger_…`), so it runs before the key is looked at.
    await pool.query(`
      DROP TABLE IF EXISTS ${name};
      CREATE TABLE ${name} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, other uuid REFERENCES ${name} (id) ON DELETE ${rule});
      CREATE TRIGGER "A_meet" AFTER DELETE ON ${name} FOR EACH ROW EXECUTE FUNCTION given_up_meet();
    `);
  }
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  lines.length = 0;
  await pool.query(`
    TRUNCATE ${RULES.map(tableName).join(', ')}, given_up_outbox;
    DROP TRIGGER IF EXISTS given_up_raise ON ${tableName('set null')};
    DROP TRIGGER IF EXISTS given_up_raise ON given_up_outbox;
  `);
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  setLoggerFactory(factory ?? consoleLoggerFactory);
  await pool.query(`DROP TABLE IF EXISTS ${RULES.map(tableName).join(', ')}, given_up_outbox; DROP SEQUENCE IF EXISTS given_up_tries`);
  await pool.end();
  await strictPool.end();
});

const repository = (rule: Rule = 'set null', client: unknown = db) => new Nodes(client, nodes(rule));
const retried = () => lines.filter((line) => line.endsWith('trying it again'));

d('two deletes that wait for each other', () => {
  test('both succeed', async () => {
    const repo = repository();
    const answers = await meet('set null', (id) => repo.delete(id));
    expect(answers.map((a) => a.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await rows('set null')).toEqual([]);
    expect(retried()).toEqual([`a write was in another's way (40P01, ${tableName('set null')}): trying it again`]);
  });

  test('both succeed under a service that records events, each event once', async () => {
    const service = new NodeService(repository());
    const answers = await meet('set null', (id) => service.delete(id));
    expect(answers.map((a) => a.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await one(`SELECT count(*)::int FROM given_up_outbox`)).toBe(2);
  });

  test('under cascade the loser finds its row gone', async () => {
    const service = new NodeService(repository('cascade'));
    const answers = await meet('cascade', (id) => service.delete(id));
    const lost = answers.filter((a) => a.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(NotFoundError);
    expect(retried()).toHaveLength(1);
  });

  test('under restrict both are told what the second try found', async () => {
    const repo = repository('restrict');
    const answers = await meet('restrict', (id) => repo.delete(id));
    expect(answers.map((a) => a.status)).toEqual(['rejected', 'rejected']);
    for (const answer of answers) {
      const { reason } = answer as PromiseRejectedResult;
      expect(reason).not.toBeInstanceOf(GivenUpError);
      expect((reason as { cause: { code: string } }).cause.code).toMatch(/^23(503|001)$/);
    }
  });
});

d('a serialization failure', () => {
  /** An update under repeatable read, while another transaction has the row and commits once the update waits. */
  async function overtaken<T>(run: () => Promise<T>): Promise<T> {
    await pool.query(`INSERT INTO ${tableName('set null')} (id, name) VALUES ('${A}', 'first')`);
    return withClient(async (holder) => {
      await holder.query('BEGIN');
      await holder.query(`UPDATE ${tableName('set null')} SET name = 'theirs' WHERE id = '${A}'`);
      const mine = run();
      await waiting('transactionid', 1);
      await holder.query('COMMIT');
      return mine;
    });
  }

  test('of a bare statement is run again', async () => {
    const repo = repository('set null', strict);
    expect((await overtaken(() => repo.update(A, { name: 'mine' })))?.name).toBe('mine');
    expect(retried()).toHaveLength(1);
  });

  test('of a transaction of the write is run again', async () => {
    const service = new NodeService(repository('set null', strict));
    expect((await overtaken(() => service.update(A, { name: 'mine' }))).name).toBe('mine');
    expect(await one(`SELECT count(*)::int FROM given_up_outbox`)).toBeGreaterThan(0);
  });
});

d('a write that is always given up', () => {
  test('runs twice alone, and answers with the tries', async () => {
    const tries = await givingUp(tableName('set null'), '40P01');
    const err = (await thrown(repository().create({ name: 'x' }))) as GivenUpError;
    expect([err.name, err.tries, await tries()]).toEqual(['GivenUpError', 2, 2]);
  });

  test('runs twice in a transaction of the service, not four times', async () => {
    const tries = await givingUp(tableName('set null'), '40001');
    const err = (await thrown(new NodeService(repository()).create({ name: 'x' }))) as GivenUpError;
    expect([err.tries, await tries()]).toEqual([2, 2]);
  });

  // Rows that name different columns go in two statements, so the batch opens a transaction of its own.
  test.each([
    ['one row', [{ id: A }]],
    ['a batch in two statements', [{ id: A }, { id: B, name: 'y' }]],
  ])('an upsert of %s runs twice', async (_what, batch) => {
    const tries = await givingUp(tableName('set null'), '40P01');
    const err = (await thrown(repository().upsert(batch))) as GivenUpError;
    expect([err.tries, await tries()]).toEqual([2, 2]);
  });

  // Written and then asked, so it has a transaction of its own and not one bare statement.
  test('an upsert of a row that names itself, given up once, is run again', async () => {
    const tries = await givingUp(tableName('set null'), '40P01', 1);
    const { row, created } = await new SelfNaming(db as never).upsertOne({ id: A, other: A });
    expect([row.other, created, await tries()]).toEqual([A, true, 2]);
    expect(await rows('set null')).toEqual([{ id: A, other: A }]);
  });

  test("runs once in a caller's transaction", async () => {
    const tries = await givingUp(tableName('set null'), '40P01');
    const repo = repository();
    const err = (await thrown(repo.transaction((tx) => repo.create({ name: 'x' }, tx)))) as GivenUpError;
    expect([err.tries, await tries()]).toEqual([0, 1]);
  });
});

d("an app's own callback runs once", () => {
  /** A callback that does something no rollback takes back, then meets a given-up statement. */
  async function sent(run: (callback: (tx: DrizzleTx | undefined) => Promise<void>) => Promise<unknown>): Promise<number> {
    await givingUp(tableName('set null'), '40P01');
    let mails = 0;
    const err = await thrown(
      run(async (tx) => {
        mails += 1;
        await (tx as DrizzleTx).insert(nodes('set null')).values({ id: A });
      }),
    );
    expect(err).toBeTruthy();
    return mails;
  }

  test('given to `writing`', async () => {
    const service = new NodeService(repository());
    expect(await sent((callback) => service.send(undefined, callback))).toBe(1);
  });

  test("given to the service's `inTransaction`", async () => {
    const service = new NodeService(repository());
    expect(await sent((callback) => service.inTransaction(callback))).toBe(1);
  });

  test('given to the exported `inTransaction`', async () => {
    expect(await sent((callback) => inTransaction(db as never, undefined, callback))).toBe(1);
  });

  test('around a create of a service that overrides `recordWrite`: once, and a 409', async () => {
    // The row is written, the override sends, and only then is the outbox given up.
    const tries = await givingUp('given_up_outbox', '40P01');
    let mails = 0;
    class Mailing extends NodeService {
      protected override async recordWrite(...args: Parameters<BaseService<Nodes, Node>['recordWrite']>): Promise<void> {
        mails += 1;
        return super.recordWrite(...args);
      }
    }
    const err = await thrown(new Mailing(repository()).create({ name: 'x' }));
    expect([mails, await tries()]).toEqual([1, 1]);
    expect(knownErrorAnswer(err)).toMatchObject({ status: 409, key: 'try_again' });
  });

  test.each(['writing', 'recordWrite', 'emitUpserted'] as const)('a service that overrides `%s` is not tried again', async (name) => {
    const tries = await givingUp('given_up_outbox', '40P01', 1);
    const service = new NodeService(repository());
    const base = (BaseService.prototype as any)[name];
    (service as any)[name] = (...args: unknown[]) => base.apply(service, args);
    expect(await thrown(service.create({ name: 'x' }))).toBeInstanceOf(Error);
    expect(await tries()).toBe(1);
  });
});

d('a create with events, given up once', () => {
  test('leaves one row and one event', async () => {
    const tries = await givingUp('given_up_outbox', '40P01', 1);
    const made: WrittenRow<Nodes> = await new NodeService(repository()).create({ name: 'x' });
    expect(made.name).toBe('x');
    expect(await one(`SELECT count(*)::int FROM ${tableName('set null')}`)).toBe(1);
    expect(await one(`SELECT count(*)::int FROM given_up_outbox`)).toBe(1);
    expect(await tries()).toBe(2);
  });
});
