/**
 * ENUM-1: a list of choices is a text column with a CHECK, against real Postgres over the generated tables and
 * repositories. A migration here is one transaction, as Drizzle's `migrate` runs every waiting one; each is undone,
 * since the schema is the other tests' too.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 -- see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const ids = {
  comm: 'a0000000-0000-4000-8000-000000000002',
  missing: 'f0000000-0000-4000-8000-0000000000ff',
};

let getTestDb: any;
let truncateAll: any;
let closeDb: any;
let sql: any;
let withRequester: any;
let CommunicationNoteRepository: any;

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  ({ getTestDb, truncateAll, closeDb } = await import('./setup'));
  ({ sql } = await import('drizzle-orm'));
  ({ withRequester } = await import('@shared/base-classes/tenant-context'));
  ({ CommunicationNoteRepository } = await import('@gen/modules/communication-notes/communication-note.repository'));
});

beforeEach(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await truncateAll();
});

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await closeDb();
});

const run = (statement: any) => getTestDb().execute(statement);
const asTenant = <T>(fn: () => Promise<T>) => withRequester({ userId: USER, organizationId: null, tenantId: TENANT }, fn);

/** The driver error `fn` is refused with, or null. */
async function violation(fn: () => Promise<unknown>): Promise<{ code: string; constraint: string } | null> {
  try {
    await fn();
    return null;
  } catch (err: any) {
    const { code, constraint } = err?.cause ?? err;
    return { code, constraint };
  }
}

const insertComm = (db: any, id: string, kind: string) =>
  db.execute(sql`INSERT INTO communications (id, tenant_id, kind, occurred_at, source, external_id)
                 VALUES (${id}, ${TENANT}, ${kind}, now(), 'src', ${id})`);

/** Run `fn` in a transaction that is always undone. */
async function migration(fn: (tx: any) => Promise<void>): Promise<void> {
  const undo = new Error('undo');
  await getTestDb()
    .transaction(async (tx: any) => {
      await fn(tx);
      throw undo;
    })
    .catch((err: unknown) => {
      if (err !== undo) throw err;
    });
}

/** The kind's CHECK made again over `choices`, as a generated migration does it. */
async function kinds(tx: any, ...choices: string[]): Promise<void> {
  const list = choices.map((c) => `'${c}'`).join(', ');
  await tx.execute(sql`ALTER TABLE communications DROP CONSTRAINT communications_kind_in`);
  await tx.execute(sql.raw(`ALTER TABLE communications ADD CONSTRAINT communications_kind_in CHECK (kind IN (${list}))`));
}

d('choices as text with a check', () => {
  test('another word is refused by the name of the check', async () => {
    expect(await violation(() => insertComm(getTestDb(), ids.comm, 'fax'))).toEqual({ code: '23514', constraint: 'communications_kind_in' });
  });

  // The derived kind of a parent that isn't there is a choice the CHECK allows, so the answer is the key's.
  test('a parent that is not there: the key refuses the row, not the check', async () => {
    const note = () => asTenant(() => new CommunicationNoteRepository(getTestDb()).create({ body: 'b', communicationId: ids.missing }));
    expect(await violation(note)).toEqual({ code: '23503', constraint: 'communication_notes_communication_992f24cd_fk' });
  });

  test('one migration adds a choice and a rule that names it', async () => {
    await migration(async (tx) => {
      await kinds(tx, 'meeting', 'email', 'message', 'call');
      await tx.execute(sql`CREATE UNIQUE INDEX one_call ON communications (tenant_id) WHERE kind = 'call'`);
      await insertComm(tx, ids.comm, 'call');
      expect(await violation(() => insertComm(tx, ids.missing, 'call'))).toEqual({ code: '23505', constraint: 'one_call' });
    });
  });

  test('a choice is removed beside a rule that names another; a row that holds it stops the migration', async () => {
    const remove = async (tx: any) => {
      await tx.execute(sql`CREATE UNIQUE INDEX one_email ON communications (tenant_id) WHERE kind = 'email'`);
      await kinds(tx, 'meeting', 'email');
    };
    await migration(async (tx) => {
      await remove(tx);
      expect(await violation(() => insertComm(tx, ids.comm, 'message'))).toMatchObject({ code: '23514' });
    });
    await insertComm(getTestDb(), ids.comm, 'message');
    expect(await violation(() => migration(remove))).toEqual({ code: '23514', constraint: 'communications_kind_in' });
  });

  test('one migration adds a kind and its table, and a row of it goes in', async () => {
    await migration(async (tx) => {
      await kinds(tx, 'meeting', 'email', 'message', 'fax');
      await tx.execute(sql`CREATE TABLE faxes (id uuid PRIMARY KEY, kind text NOT NULL DEFAULT 'fax' CHECK (kind = 'fax'),
        FOREIGN KEY (id, kind) REFERENCES communications (id, kind) ON DELETE CASCADE ON UPDATE CASCADE)`);
      await insertComm(tx, ids.comm, 'fax');
      await tx.execute(sql`INSERT INTO faxes (id) VALUES (${ids.comm})`);
      expect((await tx.execute(sql`SELECT kind FROM faxes`)).rows).toEqual([{ kind: 'fax' }]);
    });
  });

  test('a kind is renamed by one UPDATE of the base: its child and its matched rows follow', async () => {
    await insertComm(getTestDb(), ids.comm, 'meeting');
    await getTestDb().execute(sql`INSERT INTO meetings (id, tenant_id, title, starts_at) VALUES (${ids.comm}, ${TENANT}, 't', now())`);
    await getTestDb().execute(sql`INSERT INTO communication_parts (id, communication_id, tenant_id, kind, sequence)
                                  VALUES (${ids.missing}, ${ids.comm}, ${TENANT}, 'meeting', 1)`);
    await migration(async (tx) => {
      // By hand, before the rows move: every check that names the old word.
      const found = await tx.execute(sql`SELECT conrelid::regclass::text AS t, conname AS c FROM pg_constraint
        WHERE contype = 'c' AND connamespace = 'public'::regnamespace AND pg_get_constraintdef(oid) LIKE '%''meeting''%'`);
      for (const { t, c } of found.rows) await tx.execute(sql.raw(`ALTER TABLE ${t} DROP CONSTRAINT "${c}"`));
      await tx.execute(sql`UPDATE communications SET kind = 'session' WHERE kind = 'meeting'`);
      const moved = await tx.execute(sql`SELECT (SELECT kind FROM meetings) AS meeting, (SELECT kind FROM communication_parts) AS part`);
      expect(moved.rows).toEqual([{ meeting: 'session', part: 'session' }]);
    });
  });
});
