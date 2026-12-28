/**
 * KEY-1: a key whose columns change is a new key, so the change goes through on a database that has rows.
 *
 * A held reference points at its parent's `unique(id, …)`. When a `match:` joins or leaves it, the parent gets another unique and
 * loses the old one, and Postgres refuses to drop a unique a foreign key needs. drizzle-kit drops a key whose NAME is gone before
 * it drops a unique, and leaves one that kept its name for later. So the name says the columns (`keyName`).
 *
 * Real projects: YAML, `entity new`, the project's own drizzle-kit, a database of their own on the suite's server. Every step
 * compares all the foreign keys, so one that got lost on the way fails it.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Client as PgClient } from 'pg';
import { grantEverything } from '../../_grant-everything';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';

const REPO = resolve(import.meta.dir, '../../..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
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
    const r = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  return {
    rows: async (statement: string): Promise<any[]> => (await client.query(statement)).rows,
    write(entities: Record<string, object>) {
      for (const [entity, yaml] of Object.entries(entities)) writeFileSync(join(root, 'entities', `${entity}.yaml`), JSON.stringify(yaml));
      // Granted anew each time: what a step's entities ask for can change with them.
      writeFileSync(join(root, 'codegen.config.yaml'), 'runtime: vendored\npaths:\n  entities: entities\n');
      grantEverything(root);
      const { status, out } = run('bun', [join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--force']);
      if (status !== 0) throw new Error(`entity new exited ${status}\n${out}`);
    },
    /** Rewrites an emitted entity file. Each text must be there exactly once: a template that prints something else fails here. */
    edit(file: string, edits: [string, string][]) {
      const path = join(root, 'src/modules', `${file}.entity.ts`);
      let text = readFileSync(path, 'utf8');
      for (const [from, to] of edits) {
        if (text.split(from).length !== 2) throw new Error(`${file} does not hold this exactly once: ${from}\n${text}`);
        text = text.replace(from, () => to);
      }
      writeFileSync(path, text);
    },
    /** Rewrites the newest migration, as somebody who read it does. */
    editMigration(change: (sql: string) => string) {
      const newest = readdirSync(join(root, 'drizzle')).sort().at(-1)!;
      const path = join(root, 'drizzle', newest, 'migration.sql');
      writeFileSync(path, change(readFileSync(path, 'utf8')));
    },
    /**
     * drizzle-kit asks "rename or create" for a new name, and whether a column's data may go, and stops with exit 2 where nobody
     * can answer: every answer is "create", and yes.
     */
    kit(...args: string[]) {
      const hints: string[] = [];
      for (;;) {
        const answers = hints.length === 0 ? [] : ['--hints', `[${hints.join(',')}]`];
        const { status, out } = run(join(REPO, 'node_modules/.bin/drizzle-kit'), [...args, '--config', 'drizzle.config.ts', ...answers]);
        const asked = (out.match(/\{ "type": "(?:create|confirm_data_loss)".*\}/g) ?? []).filter((hint) => !hints.includes(hint));
        if (status === 2 && asked.length > 0) {
          hints.push(...asked);
          continue;
        }
        // The kit's own words for a statement the database refused, in case it exits 0 after one.
        if (status !== 0 || /query error|Error during migration/.test(out)) throw new Error(`drizzle-kit ${args.join(' ')} exited ${status}\n${out}`);
        return;
      }
    },
  };
}
type Project = Awaited<ReturnType<typeof project>>;

/** Every foreign key of the database, by name. */
const foreignKeys = async (p: Project): Promise<Record<string, string>> =>
  Object.fromEntries(
    (await p.rows(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' ORDER BY conname`)).map((r) => [r.conname, r.def]),
  );

/** Everything an upgrade can touch: each constraint, and whether each column can be NULL. */
const shape = async (p: Project) => ({
  constraints: await p.rows(
    `SELECT conrelid::regclass::text AS on_table, conname::text AS name, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
  ),
  columns: await p.rows(
    `SELECT table_name::text AS on_table, column_name::text AS name, is_nullable::text AS nullable
       FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
  ),
});

/** The two ways an app changes its database. */
const WAYS: [string, (p: Project, step: number) => void][] = [
  ['push', (p) => p.kit('push')],
  [
    'migrate',
    (p, step) => {
      p.kit('generate', '--name', `step_${step}`);
      p.kit('migrate');
    },
  ],
];

const id = (what: string) => `md5('${what}')::uuid`;

const entity = (name: string, more: object = {}) => ({
  entity: { name, plural: `${name}s` },
  tenant_scoped: true,
  fields: { title: { type: 'string', required: true } },
  ...more,
});
const ref = (target: string, more: object = {}) => ({ type: 'belongs_to', target, foreign_key: `${target}_id`, ...more });

d('a match: that joins and leaves a held reference', () => {
  const note = (order: object) =>
    entity('note', { relationships: { author: ref('author'), customer: ref('customer'), order: ref('order', order) } });
  const entities = (order: object) => ({
    author: entity('author'),
    customer: entity('customer'),
    order: entity('order', { relationships: { customer: ref('customer') } }),
    note: note(order),
  });
  const others = {
    notes_author_fk: 'FOREIGN KEY (author_id, tenant_id) REFERENCES authors(id, tenant_id) ON DELETE RESTRICT',
    notes_customer_fk: 'FOREIGN KEY (customer_id, tenant_id) REFERENCES customers(id, tenant_id) ON DELETE RESTRICT',
    orders_customer_fk: 'FOREIGN KEY (customer_id, tenant_id) REFERENCES customers(id, tenant_id) ON DELETE RESTRICT',
  };
  const HELD = { notes_order_fk: 'FOREIGN KEY (order_id, tenant_id) REFERENCES orders(id, tenant_id) ON DELETE RESTRICT' };
  const MATCHED = {
    notes_order_customer_id_tenant_id_fk:
      'FOREIGN KEY (order_id, customer_id, tenant_id) REFERENCES orders(id, customer_id, tenant_id) ON DELETE RESTRICT',
  };
  const CROSSING = { notes_order_customer_id_fk: 'FOREIGN KEY (order_id, customer_id) REFERENCES orders(id, customer_id) ON DELETE RESTRICT' };
  const match = { match: ['customer_id'] };
  const steps: [string, object, Record<string, string>][] = [
    ['held', {}, HELD],
    ['matched', match, MATCHED],
    ['matched, and free to leave the tenant', { ...match, cross_tenant: true }, CROSSING],
    ['matched again', match, MATCHED],
    ['held again', {}, HELD],
  ];

  /** One clean row in every table, written once the tables are there. */
  const seed = async (p: Project) => {
    const insert = (table: string, columns: Record<string, string> = {}) =>
      p.rows(
        `INSERT INTO ${table} (${['id', 'title', 'tenant_id', ...Object.keys(columns)].join(', ')})
         VALUES (${[id(table), `'t'`, `'${TENANT}'`, ...Object.values(columns)].join(', ')})`,
      );
    await insert('authors');
    await insert('customers');
    await insert('orders', { customer_id: id('customers') });
    await insert('notes', { author_id: id('authors'), customer_id: id('customers'), order_id: id('orders') });
  };

  for (const [way, apply] of WAYS) {
    test(`by ${way}: the key changes, every other key and the rows stay`, async () => {
      const p = await project(`key_upgrade_${way}`);
      for (const [i, [what, order, key]] of steps.entries()) {
        p.write(entities(order));
        apply(p, i);
        expect({ what, keys: await foreignKeys(p) }).toEqual({ what, keys: { ...others, ...key } });
        if (i === 0) await seed(p);
        expect(await p.rows('SELECT order_id = md5(\'orders\')::uuid AS held FROM notes')).toEqual([{ held: true }]);
      }
    }, TIMEOUT);

    // The old column goes, and Postgres takes every key over it along: a key of the same name could not be dropped after that.
    test(`by ${way}: a reference that moves to another column is a new key`, async () => {
      const p = await project(`key_upgrade_column_${way}`);
      p.write(entities({ nullable: true }));
      apply(p, 0);
      expect(await foreignKeys(p)).toEqual({ ...others, ...HELD });
      await seed(p);
      p.write(entities({ nullable: true, foreign_key: 'placed_order_id' }));
      apply(p, 1);
      expect(await foreignKeys(p)).toEqual({
        ...others,
        notes_order_placed_order_id_fk: 'FOREIGN KEY (placed_order_id, tenant_id) REFERENCES orders(id, tenant_id) ON DELETE RESTRICT',
      });
      expect(await p.rows('SELECT customer_id = md5(\'customers\')::uuid AS kept, placed_order_id FROM notes')).toEqual([{ kept: true, placed_order_id: null }]);
    }, TIMEOUT);

    // A role's default column has its target in it, so another target is another column.
    test(`by ${way}: a role that gets another target is a new key`, async () => {
      const actor = (name: string) => entity(name, { entity: { name, plural: `${name}s`, patterns: ['Actor'], config: { Actor: { kind: 'individual' } } } });
      const set = (target: string) => ({
        member: actor('member'),
        guest: actor('guest'),
        call: entity('call', { entity: { name: 'call', plural: 'calls', patterns: ['Communication'] }, roles: { host: { target, cardinality: 'one', nullable: true } } }),
      });
      const key = (target: string) => ({
        [`calls_host_host_${target}_id_fk`]: `FOREIGN KEY (host_${target}_id, tenant_id) REFERENCES ${target}s(id, tenant_id) ON DELETE RESTRICT`,
      });
      const p = await project(`key_upgrade_role_${way}`);
      p.write(set('member'));
      apply(p, 0);
      expect(await foreignKeys(p)).toEqual(key('member'));
      await p.rows(`INSERT INTO members (id, title, tenant_id) VALUES (${id('member')}, 't', '${TENANT}')`);
      await p.rows(`INSERT INTO calls (id, title, tenant_id, host_member_id) VALUES (${id('call')}, 't', '${TENANT}', ${id('member')})`);
      p.write(set('guest'));
      apply(p, 1);
      expect(await foreignKeys(p)).toEqual(key('guest'));
      expect(await p.rows('SELECT title, host_guest_id FROM calls')).toEqual([{ title: 't', host_guest_id: null }]);
    }, TIMEOUT);
  }
});

d('the keys of 0.37', () => {
  const ENTITIES = {
    author: entity('author'),
    order: entity('order', { fields: { title: { type: 'string', required: true }, channel: { type: 'string', required: true } } }),
    doc: entity('doc', {
      discriminator: 'kind',
      fields: { title: { type: 'string', required: true }, kind: { type: 'enum', choices: ['memo', 'letter'], required: true } },
    }),
    memo: { entity: { name: 'memo', plural: 'memos' }, inherits: 'doc', fields: { body: { type: 'string', required: true } } },
    entry: entity('entry', {
      entity: { name: 'entry', plural: 'entries' },
      relationships: { author: ref('author'), order: ref('order', { match: ['channel'], nullable: true }), doc: ref('doc', { match: { doc_kind: 'kind' } }) },
    }),
    line: entity('line', { relationships: { entry: { type: 'part_of', target: 'entry', foreign_key: 'entry_id', inverse: 'lines' } } }),
  };
  const FAMILY = { memos_doc_tenant_fk: 'FOREIGN KEY (id, tenant_id) REFERENCES docs(id, tenant_id) ON DELETE CASCADE' };
  // A key that carries a kind follows a renamed one (ENUM-1).
  const NOW = {
    ...FAMILY,
    memos_doc_kind_fk: 'FOREIGN KEY (id, kind) REFERENCES docs(id, kind) ON UPDATE CASCADE ON DELETE CASCADE',
    entries_author_fk: 'FOREIGN KEY (author_id, tenant_id) REFERENCES authors(id, tenant_id) ON DELETE RESTRICT',
    entries_order_channel_tenant_id_fk: 'FOREIGN KEY (order_id, channel, tenant_id) REFERENCES orders(id, channel, tenant_id) ON DELETE RESTRICT',
    entries_doc_doc_kind_kind_tenant_id_fk: 'FOREIGN KEY (doc_id, doc_kind, tenant_id) REFERENCES docs(id, kind, tenant_id) ON UPDATE CASCADE ON DELETE RESTRICT',
    lines_entry_fk: 'FOREIGN KEY (entry_id, tenant_id) REFERENCES entries(id, tenant_id) ON DELETE CASCADE',
  };
  const RELEASED = {
    ...FAMILY,
    memos_doc_kind_fk: 'FOREIGN KEY (id, kind) REFERENCES docs(id, kind) ON DELETE CASCADE',
    entries_author_id_authors_id_fkey: 'FOREIGN KEY (author_id) REFERENCES authors(id) ON DELETE RESTRICT',
    entries_order_match_fk: 'FOREIGN KEY (order_id, channel) REFERENCES orders(id, channel) ON DELETE RESTRICT',
    entries_doc_match_fk: 'FOREIGN KEY (doc_id, doc_kind) REFERENCES docs(id, kind) ON DELETE RESTRICT',
    lines_entry_match_fk: 'FOREIGN KEY (entry_id, tenant_id) REFERENCES entries(id, tenant_id) ON DELETE CASCADE',
  };

  const target = (table: string, columns: string, props: string) => `    unique('${table}_id_${columns}_uniq').on(tCols.id, ${props}),\n`;
  const key = (name: string, columns: string, foreign: string) =>
    `    foreignKey({\n      name: '${name}',\n      columns: [${columns}],\n      foreignColumns: [${foreign}],\n    })`;
  const canBeNull: [string, string] = [`uuid('tenant_id').notNull()`, `uuid('tenant_id')`];

  const enumKind = (column: string, choices: string): [string, string][] => [[`text('${column}', { enum: ${choices} })`, `docKindEnum('${column}')`]];
  const FROM_DOC: [string, string] = [`import { docs } from`, `import { docKindEnum, docs } from`];

  /**
   * The project as 0.37 printed it. A reference between two tenants had a key of its one column, named by drizzle-kit; a
   * `match:` key had no tenant and was `…_match_fk`, as a part's was; the CHECK beside an optional one was `…_match_check`; and the
   * tenant column could be NULL, except in a family and on a part and its owner. A kind was a Postgres enum type, and no key followed a
   * renamed one.
   */
  const write037 = (p: Project) => {
    p.write(ENTITIES);
    p.edit('authors/author', [canBeNull, [target('authors', 'tenant_id', 'tCols.tenantId'), '']]);
    p.edit('orders/order', [
      canBeNull,
      [target('orders', 'channel_tenant_id', 'tCols.channel, tCols.tenantId'), target('orders', 'channel', 'tCols.channel')],
    ]);
    p.edit('docs/doc', [
      ...enumKind('kind', `['memo', 'letter']`),
      [`export const docs =`, `export const docKindEnum = pgEnum('doc_kind', ['memo', 'letter']);\n\nexport const docs =`],
      ['  pgTable,\n', '  pgEnum,\n  pgTable,\n'],
      [`    check('docs_kind_in', sql\`\${tCols.kind} IN ('memo', 'letter')\`),\n`, ''],
      [target('docs', 'kind_tenant_id', 'tCols.kind, tCols.tenantId'), ''],
    ]);
    p.edit('memos/memo', [...enumKind('kind', `['memo']`), FROM_DOC, [`.onDelete('cascade').onUpdate('cascade')`, `.onDelete('cascade')`]]);
    p.edit('entries/entry', [
      ...enumKind('doc_kind', `['memo', 'letter']`),
      FROM_DOC,
      [`    check('entries_doc_kind_in', sql\`\${tCols.docKind} IN ('memo', 'letter')\`),\n`, ''],
      [`.onDelete('restrict').onUpdate('cascade')`, `.onDelete('restrict')`],
      [`authorId: uuid('author_id').notNull(),`, `authorId: uuid('author_id').notNull().references(() => authors.id, { onDelete: 'restrict' }),`],
      [`${key('entries_author_fk', 'tCols.authorId, tCols.tenantId', 'authors.id, authors.tenantId')}.onDelete('restrict'),\n`, ''],
      [
        key('entries_order_channel_tenant_id_fk', 'tCols.orderId, tCols.channel, tCols.tenantId', 'orders.id, orders.channel, orders.tenantId'),
        key('entries_order_match_fk', 'tCols.orderId, tCols.channel', 'orders.id, orders.channel'),
      ],
      [`check('entries_order_id_needs_channel_match_check', `, `check('entries_order_match_check', `],
      [
        key('entries_doc_doc_kind_kind_tenant_id_fk', 'tCols.docId, tCols.docKind, tCols.tenantId', 'docs.id, docs.kind, docs.tenantId'),
        key('entries_doc_match_fk', 'tCols.docId, tCols.docKind', 'docs.id, docs.kind'),
      ],
    ]);
    p.edit('lines/line', [[`name: 'lines_entry_fk'`, `name: 'lines_entry_match_fk'`]]);
  };

  /**
   * What `docs/consumer/drizzle.md` ("An existing app's first migration from enum types") has an app do by hand: Postgres doesn't
   * change a type under a rule that names it.
   */
  const KIND_KEY = 'DROP CONSTRAINT "memos_doc_kind_fk"';
  const KIND_CHECK = 'DROP CONSTRAINT "memos_kind_check"';
  const upgrade: Record<string, (p: Project) => Promise<void>> = {
    async push(p) {
      await p.rows(`ALTER TABLE "memos" ${KIND_KEY}, ${KIND_CHECK}`);
      p.kit('push');
    },
    async migrate(p) {
      generateUpgrade(p);
      p.kit('migrate');
    },
  };
  const generateUpgrade = (p: Project) => {
    p.kit('generate', '--name', 'upgrade');
    p.editMigration((sql) => {
      // The file replaces the key itself, to add the clause: its drop moves to the top.
      if (sql.split(`${KIND_KEY}, ADD`).length !== 2) throw new Error(`the migration does not replace the kind key once:\n${sql}`);
      return [
        `ALTER TABLE "memos" ${KIND_KEY}, ${KIND_CHECK};`,
        sql.replace(`${KIND_KEY}, ADD`, 'ADD'),
        `ALTER TABLE "memos" ADD CONSTRAINT "memos_kind_check" CHECK ("kind" = 'memo');`,
      ].join('--> statement-breakpoint\n');
    });
  };

  const checks = async (p: Project) => (await p.rows(`SELECT conname FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace ORDER BY 1`)).map((r) => r.conname);
  const COUNTS = `SELECT (SELECT count(*) FROM memos)::int AS memos, (SELECT count(*) FROM entries)::int AS entries, (SELECT count(*) FROM lines)::int AS lines`;
  const seed = async (p: Project) => {
    await p.rows(`INSERT INTO authors (id, title, tenant_id) VALUES (${id('author')}, 't', '${TENANT}'), (${id('theirs')}, 't', '${OTHER}')`);
    await p.rows(`INSERT INTO orders (id, title, channel, tenant_id) VALUES (${id('order')}, 't', 'web', '${TENANT}')`);
    await p.rows(`INSERT INTO docs (id, title, kind, tenant_id) VALUES (${id('memo')}, 't', 'memo', '${TENANT}'), (${id('letter')}, 't', 'letter', '${TENANT}')`);
    await p.rows(`INSERT INTO memos (id, body, tenant_id) VALUES (${id('memo')}, 'b', '${TENANT}')`);
    await entry(p, 'entry', 'author');
    // One with no order, so with no channel either: what the CHECK beside the key lets through.
    await p.rows(`INSERT INTO entries (id, title, author_id, doc_id, doc_kind, tenant_id) VALUES (${id('loose')}, 't', ${id('author')}, ${id('letter')}, 'letter', '${TENANT}')`);
    await p.rows(`INSERT INTO lines (id, title, entry_id, tenant_id) VALUES (${id('line')}, 't', ${id('entry')}, '${TENANT}')`);
  };
  const entry = (p: Project, name: string, author: string) =>
    p.rows(
      `INSERT INTO entries (id, title, author_id, order_id, channel, doc_id, doc_kind, tenant_id)
       VALUES (${id(name)}, 't', ${id(author)}, ${id('order')}, 'web', ${id('letter')}, 'letter', '${TENANT}')`,
    );

  let fresh: Awaited<ReturnType<typeof shape>>;
  beforeAll(async () => {
    if (!SHOULD_RUN_SCAFFOLD) return;
    const p = await project('key_upgrade_fresh');
    p.write(ENTITIES);
    p.kit('push');
    expect(await foreignKeys(p)).toEqual(NOW);
    fresh = await shape(p);
  }, TIMEOUT);

  for (const [way, apply] of WAYS) {
    test(`by ${way}, with rows: every old key goes, every new one is there`, async () => {
      const p = await project(`key_upgrade_037_${way}`);
      write037(p);
      apply(p, 0);
      expect(await foreignKeys(p)).toEqual(RELEASED);
      expect(await checks(p)).toEqual(['entries_order_match_check', 'memos_kind_check']);
      await seed(p);

      p.write(ENTITIES);
      await upgrade[way](p);
      expect(await foreignKeys(p)).toEqual(NOW);
      expect(await shape(p)).toEqual(fresh);
      expect(await checks(p)).toEqual(['docs_kind_in', 'entries_doc_kind_in', 'entries_order_id_needs_channel_match_check', 'memos_kind_check']);
      expect(await p.rows(`SELECT typname FROM pg_type WHERE typtype = 'e'`)).toEqual([]);
      expect(await p.rows(COUNTS)).toEqual([{ memos: 1, entries: 2, lines: 1 }]);
    }, TIMEOUT);
  }

  test('a migration over a row that points across changes nothing, and goes through once the row is right', async () => {
    const p = await project('key_upgrade_037_bad_row');
    write037(p);
    p.kit('generate', '--name', 'released');
    p.kit('migrate');
    await seed(p);
    await entry(p, 'across', 'theirs');
    const before = await shape(p);

    p.write(ENTITIES);
    generateUpgrade(p);
    expect(() => p.kit('migrate')).toThrow(/violates foreign key constraint "entries_author_fk"/);
    expect(await shape(p)).toEqual(before);
    expect(await p.rows(COUNTS)).toEqual([{ memos: 1, entries: 3, lines: 1 }]);

    // The row was the only thing in the way: the same migration, unchanged.
    await p.rows(`UPDATE entries SET author_id = ${id('author')} WHERE id = ${id('across')}`);
    p.kit('migrate');
    expect(await shape(p)).toEqual(fresh);
  }, TIMEOUT);
});
