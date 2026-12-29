/**
 * LAYER-3 — a project whose entities declare `emits:`, generated here with its own typed bus, writing through its own
 * generated use cases on a pool of ONE connection.
 *
 * The scaffold app declares no `emits:`, so nothing else runs a declared event's update and delete as they are generated.
 * They never came back once: the delete's use case and the update's service read the row outside the transaction they had
 * opened, and on one connection that read waits for the transaction that waits for it. Here such a read gives up after two
 * seconds and names itself, instead of hanging the run.
 *
 * The same project holds IMPORT-1: what a service's upsert by natural key publishes, and that it publishes nothing for a
 * row that was already so.
 *
 * Gated behind SCAFFOLD_INTEGRATION=1 — see ./_skip-guard.ts.
 */
import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SHOULD_RUN_SCAFFOLD, d } from './_skip-guard';
import { grantEverything } from '../../_grant-everything';

const REPO = path.resolve(import.meta.dir, '../../..');
// Under the repo, so the project finds the repo's own packages: a second copy of drizzle-orm would be another library.
const DIR = path.join(REPO, 'test', 'tmp', `emits-one-connection-${process.pid}`);
const DATABASE = `emits_one_connection_${process.pid}`;
const USER = '33333333-3333-4333-8333-333333333333';

const emits = (name: string, field: string) =>
  `emits: [${name}_created, ${name}_updated, ${name}_deleted]\nevents:\n` +
  ['created', 'updated', 'deleted']
    .map((write) => `  - { name: ${name}_${write}, queue: domain-events, body: { ${name}_id: uuid, ${field}: string, updated_by: uuid } }\n`)
    .join('');

const ENTITIES = {
  // A plain entity whose delete keeps the row, and a kind of a base, whose delete takes both its rows with it.
  invoice: `entity: { name: invoice, plural: invoices }\nbehaviors: [timestamps, soft_delete]\nfields: { title: { type: string, required: true } }\n${emits('invoice', 'title')}`,
  parcel:
    'entity: { name: parcel, plural: parcels }\ndiscriminator: kind\n' +
    'fields: { kind: { type: enum, choices: [crate, bag], required: true }, label: { type: string, required: true } }\n' +
    'unique_indexes: [{ fields: [label], natural_key: true }]\n',
  crate: `entity: { name: crate, plural: crates }\ninherits: parcel\nfields: { wood: { type: string, required: true } }\n${emits('crate', 'label')}`,
  // What an import writes (IMPORT-1): one entity with both events, and one that declares only the first and records no
  // lifecycle events, so its declared event alone asks for the transaction.
  purchase:
    'entity: { name: purchase, plural: purchases }\nbehaviors: [timestamps, soft_delete]\n' +
    'fields: { reference: { type: string, required: true }, amount: { type: decimal } }\n' +
    `unique_indexes: [{ fields: [reference], natural_key: true }]\n${emits('purchase', 'reference')}`,
  // A kind whose base's delete keeps the row: an import changes it, and leaves it deleted.
  vessel:
    'entity: { name: vessel, plural: vessels }\nbehaviors: [soft_delete]\ndiscriminator: kind\n' +
    'fields: { kind: { type: enum, choices: [cask, urn], required: true }, label: { type: string, required: true } }\n' +
    'unique_indexes: [{ fields: [label], natural_key: true }]\n',
  cask: `entity: { name: cask, plural: casks }\ninherits: vessel\nfields: { wood: { type: string, required: true } }\n${emits('cask', 'label')}`,
  receipt:
    'entity: { name: receipt, plural: receipts }\ngenerate: { lifecycle_events: false }\n' +
    'fields: { reference: { type: string, required: true }, note: { type: string } }\n' +
    'unique_indexes: [{ fields: [reference], natural_key: true }]\n' +
    'emits: [receipt_created]\nevents:\n  - { name: receipt_created, queue: domain-events, body: { receipt_id: uuid, reference: string } }\n',
};

/** What each entity is created with and then changed to, and the declared events' rows in between. */
const WRITES = [
  { entity: 'invoice', plural: 'invoices', input: { title: 'First' }, patch: { title: 'Second' }, field: 'title' },
  { entity: 'crate', plural: 'crates', input: { label: 'First', wood: 'oak' }, patch: { label: 'Second' }, field: 'label' },
] as const;

let admin: any;
let one: any;
let db: any;
let sql: any;
let asActor: any;
const useCases: Record<string, any> = {};
const services: Record<string, any> = {};

function run(command: string, args: string[], env: Record<string, string> = {}): void {
  const r = spawnSync(command, args, { cwd: DIR, encoding: 'utf8', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${r.status}:\n${r.stdout}${r.stderr}`);
}
const cli = (...args: string[]) => run('bun', [path.join(REPO, 'src/cli/index.ts'), ...args]);
const load = (file: string) => import(path.join(DIR, 'src', file));
const pascal = (name: string) => name[0]!.toUpperCase() + name.slice(1);

beforeAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  const { scaffoldDatabaseUrl } = require('../harness-env');
  const { Client, Pool } = await import('pg');
  const url = new URL(scaffoldDatabaseUrl());
  admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DATABASE}`);
  url.pathname = `/${DATABASE}`;

  fs.mkdirSync(path.join(DIR, 'entities'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'package.json'), '{ "name": "emits-one-connection", "private": true }\n');
  cli('project', 'init', '--yes', '--with-tsconfig', '--runtime', 'vendored');
  cli('subsystem', 'install', 'events', '--yes');
  for (const [name, yaml] of Object.entries(ENTITIES)) fs.writeFileSync(path.join(DIR, 'entities', `${name}.yaml`), yaml);
  grantEverything(DIR);
  cli('entity', 'new', '--all', '--force');
  // The config `project init` wrote, over the one generated schema file, which has the events table too (SCHEMA-1).
  run('bunx', ['drizzle-kit', 'push', '--force'], { DATABASE_URL: url.toString() });

  ({ sql } = await import('drizzle-orm'));
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const { relations, SCOPES } = await load('generated/relations');
  const { scopedClient } = await load('shared/base-classes/scoped-client');
  const { DrizzleEventBus } = await load('shared/subsystems/events/event-bus.drizzle-backend');
  const { TypedEventBus } = await load('shared/subsystems/events/generated/bus');
  one = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 2000 });
  db = scopedClient(drizzle({ client: one, relations }), SCOPES);

  const { asActor: actor, testAccess } = await load('shared/access/testing');
  asActor = actor;
  const bus = new DrizzleEventBus(db, testAccess());
  const { ParcelRepository } = await load('modules/parcels/parcel.repository');
  for (const { entity, plural } of WRITES) {
    const { [`${pascal(entity)}Repository`]: Repository } = await load(`modules/${plural}/${entity}.repository`);
    const { [`${pascal(entity)}Service`]: Service } = await load(`modules/${plural}/${entity}.service`);
    const service = new Service(new Repository(db, new ParcelRepository(db)), new TypedEventBus(bus, false));
    service.eventBus = bus; // as Nest injects it
    services[entity] = service;
    useCases[entity] = {};
    for (const write of ['create', 'update', 'delete']) {
      const file = await load(`modules/${plural}/use-cases/${write}-${entity}.use-case`);
      useCases[entity][write] = new file[`${pascal(write)}${pascal(entity)}UseCase`](service);
    }
  }
  const { VesselRepository } = await load('modules/vessels/vessel.repository');
  const { CaskRepository } = await load('modules/casks/cask.repository');
  const { CaskService } = await load('modules/casks/cask.service');
  services.cask = new CaskService(new CaskRepository(db, new VesselRepository(db)), new TypedEventBus(bus, false));
  services.cask.eventBus = bus;
  for (const entity of ['purchase', 'receipt']) {
    const { [`${pascal(entity)}Repository`]: Repository } = await load(`modules/${entity}s/${entity}.repository`);
    const { [`${pascal(entity)}Service`]: Service } = await load(`modules/${entity}s/${entity}.service`);
    services[entity] = new Service(new Repository(db), new TypedEventBus(bus, false));
    services[entity].eventBus = bus;
  }
}, 120_000);

afterAll(async () => {
  if (!SHOULD_RUN_SCAFFOLD) return;
  await one?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  await admin?.end();
  fs.rmSync(DIR, { recursive: true, force: true });
});

beforeEach(async () => {
  if (SHOULD_RUN_SCAFFOLD) await db.execute(sql.raw('TRUNCATE invoices, parcels, crates, vessels, casks, purchases, receipts, domain_events CASCADE'));
});

/** What the use cases ask for. */
const HOLDS = ['invoice', 'crate', 'cask', 'purchase', 'receipt'].flatMap((entity) => ['create', 'update', 'delete'].map((write) => `${entity}.${write}`));
const as = <T>(fn: () => Promise<T>): Promise<T> => asActor({ userId: USER, holds: HOLDS }, fn);
/** The declared events, in the order they were written: each write is its own transaction. */
const declared = async () =>
  (await db.execute(sql.raw(`SELECT type, payload FROM domain_events WHERE tier = 'domain' ORDER BY occurred_at`))).rows;

d('a declared event’s write, through the generated use case, on one connection', () => {
  for (const { entity, input, patch, field } of WRITES) {
    test(`${entity}: create, update and delete each come back, with the row they wrote in their event`, async () => {
      const { id } = await as<{ id: string }>(() => useCases[entity].create.execute(input));
      await as(() => useCases[entity].update.execute(id, patch));
      await as(() => useCases[entity].delete.execute(id));
      const payload = (value: string) => ({ [`${entity}Id`]: id, [field]: value, updatedBy: USER });
      expect(await declared()).toEqual([
        { type: `${entity}_created`, payload: payload('First') },
        { type: `${entity}_updated`, payload: payload('Second') },
        { type: `${entity}_deleted`, payload: payload('Second') },
      ]);
    });

    test(`${entity}: an update and a delete of a row that isn't there come back too, with nothing recorded`, async () => {
      const missing = '99999999-9999-4999-8999-999999999999';
      for (const write of [() => useCases[entity].update.execute(missing, patch), () => useCases[entity].delete.execute(missing)]) {
        await expect(as(write)).rejects.toThrow(`${pascal(entity)} ${missing} not found`);
      }
      expect(await declared()).toEqual([]);
    });
  }
});

/** How many events of each type are stored, lifecycle and declared alike. */
const events = async (): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await db.execute(sql.raw('SELECT type, count(*)::int AS n FROM domain_events GROUP BY type ORDER BY type'))).rows.map((r: any) => [r.type, r.n]),
  );
/** What would show a write: each row's version and the time it was last changed. */
const versions = async (table: string): Promise<any[]> =>
  (await db.execute(sql.raw(`SELECT reference, xmin::text AS xmin, updated_at FROM ${table} ORDER BY reference`))).rows;

d('an import records what it changed, and only that (IMPORT-1)', () => {
  const file = [
    { reference: 'a', amount: '12.50' },
    { reference: 'b', amount: '3' },
    { reference: 'c', amount: '7' },
  ];
  const importing = async (rows: typeof file, tx?: unknown) => {
    const flags: string[] = [];
    for (const row of rows) {
      const written = await services.purchase.upsertByNaturalKey(row, tx);
      flags.push(written.created ? 'new' : written.changed ? 'changed' : 'same');
    }
    return flags;
  };

  test('one file three times: all new, then nothing, then the one row that changed', async () => {
    expect(await as(() => importing(file))).toEqual(['new', 'new', 'new']);
    expect(await events()).toEqual({ 'purchase.created': 3, purchase_created: 3 });
    const first = await versions('purchases');

    expect(await as(() => importing([{ ...file[0]!, amount: '12.5' }, ...file.slice(1)]))).toEqual(['same', 'same', 'same']);
    expect(await events()).toEqual({ 'purchase.created': 3, purchase_created: 3 });
    expect(await versions('purchases')).toEqual(first);

    expect(await as(() => importing([file[0]!, { reference: 'b', amount: '4' }, file[2]!]))).toEqual(['same', 'changed', 'same']);
    expect(await events()).toEqual({ 'purchase.created': 3, 'purchase.updated': 1, purchase_created: 3, purchase_updated: 1 });
    const third = await versions('purchases');
    expect([third[0], third[2]]).toEqual([first[0], first[2]]);
    expect(third[1].xmin).not.toBe(first[1].xmin);
    expect(new Date(third[1].updated_at).getTime()).toBeGreaterThan(new Date(first[1].updated_at).getTime());
    expect((await declared()).at(-1)).toMatchObject({ type: 'purchase_updated', payload: { reference: 'b', updatedBy: USER } });
  });

  test('a soft-deleted row that changes records the lifecycle event, and not the declared one', async () => {
    await as(() => importing(file));
    await db.execute(sql.raw('UPDATE purchases SET deleted_at = now()'));
    expect(await as(() => importing([file[0]!, { reference: 'b', amount: '4' }, file[2]!]))).toEqual(['same', 'changed', 'same']);
    expect(await events()).toEqual({ 'purchase.created': 3, 'purchase.updated': 1, purchase_created: 3 });
  });

  test('so does a family child whose base row is soft-deleted', async () => {
    const upsert = (wood: string) => as<any>(() => services.cask.upsertByNaturalKey({ label: 'L', wood }));
    await upsert('oak');
    await db.execute(sql.raw('UPDATE vessels SET deleted_at = now()'));
    expect((await upsert('ash')).changed).toBe(true);
    expect(await events()).toEqual({ 'cask.created': 1, 'cask.updated': 1, cask_created: 1, 'vessel.created': 1, 'vessel.updated': 1 });
  });

  test('a failure later in the caller`s transaction leaves neither row nor event', async () => {
    const failing = () =>
      db.transaction(async (tx: unknown) => {
        await importing(file, tx);
        throw new Error('later');
      });
    await expect(as(failing)).rejects.toThrow('later');
    expect([await versions('purchases'), await events()]).toEqual([[], {}]);
  });

  test('an entity with only `_created` declared and no lifecycle events records that one, in the upsert`s transaction', async () => {
    const upsert = (note: string) => as<any>(() => services.receipt.upsertByNaturalKey({ reference: 'r', note }));
    expect((await upsert('x')).created).toBe(true);
    expect([(await upsert('x')).changed, (await upsert('y')).changed]).toEqual([false, true]);
    expect(await events()).toEqual({ receipt_created: 1 });

    // The event can't be stored: the row goes back with it, so the event was asked for on the write's transaction.
    await db.execute(sql.raw(`ALTER TABLE domain_events ADD CONSTRAINT no_receipts CHECK (type <> 'receipt_created') NOT VALID`));
    try {
      await expect(as(() => services.receipt.upsertByNaturalKey({ reference: 's' }))).rejects.toThrow();
    } finally {
      await db.execute(sql.raw('ALTER TABLE domain_events DROP CONSTRAINT no_receipts'));
    }
    expect((await db.execute(sql.raw('SELECT reference FROM receipts'))).rows).toEqual([{ reference: 'r' }]);
  });

  test('a family child publishes its own event with its flat row, and nothing when unchanged', async () => {
    const upsert = (wood: string) => as<any>(() => services.crate.upsertByNaturalKey({ label: 'L', wood }));
    const { row } = await upsert('oak');
    expect((await upsert('oak')).changed).toBe(false);
    await upsert('ash');
    expect(await declared()).toEqual(
      ['crate_created', 'crate_updated'].map((type) => ({ type, payload: { crateId: row.id, label: 'L', updatedBy: USER } })),
    );
    expect(await events()).toEqual({ 'crate.created': 1, 'crate.updated': 1, crate_created: 1, crate_updated: 1, 'parcel.created': 1, 'parcel.updated': 1 });
  });
});
