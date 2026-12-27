/**
 * LAYER-3 — a project whose entities declare `emits:`, generated here with its own typed bus, writing through its own
 * generated use cases on a pool of ONE connection.
 *
 * The scaffold app declares no `emits:`, so nothing else runs a declared event's update and delete as they are generated.
 * They never came back once: the delete's use case and the update's service read the row outside the transaction they had
 * opened, and on one connection that read waits for the transaction that waits for it. Here such a read gives up after two
 * seconds and names itself, instead of hanging the run.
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
    'fields: { kind: { type: enum, choices: [crate, bag], required: true }, label: { type: string, required: true } }\n',
  crate: `entity: { name: crate, plural: crates }\ninherits: parcel\nfields: { wood: { type: string, required: true } }\n${emits('crate', 'label')}`,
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
    useCases[entity] = {};
    for (const write of ['create', 'update', 'delete']) {
      const file = await load(`modules/${plural}/use-cases/${write}-${entity}.use-case`);
      useCases[entity][write] = new file[`${pascal(write)}${pascal(entity)}UseCase`](service);
    }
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
  if (SHOULD_RUN_SCAFFOLD) await db.execute(sql.raw('TRUNCATE invoices, parcels, crates, domain_events CASCADE'));
});

/** What the use cases ask for. */
const HOLDS = WRITES.flatMap(({ entity }) => ['create', 'update', 'delete'].map((write) => `${entity}.${write}`));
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
