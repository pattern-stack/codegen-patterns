/**
 * SYNC-TX-1: a sync as an app assembles it, on real Postgres, through the GENERATED sink and change emitter (`ticket`,
 * surface `crm`, `emit_changes: true`), the runner, and the Drizzle run log, cursor store and event outbox. Shared by
 * `sync-record*.test.ts` and the process they kill (`sync-record.child.ts`).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { IntegrationRunner } from '@shared/subsystems/integration/integration-runner';
import { DeepEqualDiffer } from '@shared/subsystems/integration/deep-equal.differ';
import { RunsInHand } from '@shared/subsystems/integration/runs-in-hand';
import { PostgresCursorStore } from '@shared/subsystems/integration/integration-cursor-store.drizzle-backend';
import { DrizzleIntegrationRunRecorder } from '@shared/subsystems/integration/integration-run-recorder.drizzle-backend';
import { DrizzleEventBus } from '@shared/subsystems/events/event-bus.drizzle-backend';
import { testAccess } from '@shared/access/testing';
import { scopedClient } from '@shared/base-classes/scoped-client';
import { AttributeDefinitionRepository } from '@gen/modules/attribute-definitions/attribute-definition.repository';
import { DossierRepository } from '@gen/modules/dossiers/dossier.repository';
import { FieldValueRepository } from '@gen/modules/field-values/field-value.repository';
import { FieldValueService } from '@gen/modules/field-values/field-value.service';
import { TicketRepository } from '@gen/modules/tickets/ticket.repository';
import { TicketSink } from '@gen/integrations/crm/sinks/ticket.sink';
import { TicketChangeEmitter } from '@gen/integrations/crm/sinks/ticket.change-emitter';
import { relations, SCOPES } from '@gen/generated/relations';
import { scaffoldDatabaseUrl } from '../harness-env';
import { getTestDb } from './setup';

export const PROVIDER = 'helpdesk';

export type Ticket = { externalId: string; title: string; amount: string | null };
export const change = (externalId: string, at: number, record: Partial<Ticket> = {}, operation = 'updated') => ({
  externalId,
  operation,
  record: { externalId, title: `ticket ${externalId}`, amount: null, ...record },
  cursor: { at },
  source: 'poll' as const,
});
export type TicketChange = ReturnType<typeof change>;

export const POINTS = ['before-row', 'after-row', 'after-event', 'after-log', 'after-commit'] as const;
export type Point = (typeof POINTS)[number];

/** What `t-1`, between two new records, is to the run that is killed. */
const TARGETS = {
  new: change('t-1', 2),
  changed: change('t-1', 2, { title: 'mended' }),
  deleted: change('t-1', 2, {}, 'deleted'),
};
export type Kind = keyof typeof TARGETS;
export const KINDS = Object.keys(TARGETS) as Kind[];
export const targetOf = (kind: Kind): TicketChange[] => [change('t-0', 1), TARGETS[kind], change('t-2', 3)];

/** A client of its own, for a test that needs a pool of a known size. A connection it cannot get in time is an error. */
export function database(max: number, isolation?: string) {
  const pool = new Pool({
    connectionString: scaffoldDatabaseUrl(),
    max,
    connectionTimeoutMillis: 3000,
    // the default of this client's sessions, as a database's own may be
    ...(isolation ? { options: `-c default_transaction_isolation=${isolation.replace(' ', '\\ ')}` } : {}),
  });
  return { db: scopedClient(drizzle({ client: pool, relations }), SCOPES), close: () => pool.end() };
}

export const rows = async (statement: string): Promise<any[]> => (await getTestDb().execute(sql.raw(statement))).rows as any[];

export async function subscription(): Promise<string> {
  const [row] = await rows(
    `INSERT INTO integration_subscriptions (connection_id, adapter, domain) VALUES ('c-${randomUUID()}', '${PROVIDER}', 'ticket') RETURNING id`,
  );
  return row.id;
}

export interface Options {
  readonly db?: any;
  /** The source throws after this many changes. */
  readonly breakAfter?: number;
  /** Awaited before the source gives its `n`th change (from 0) of the run. */
  readonly before?: (n: number) => Promise<void>;
  readonly tenantId?: string | null;
  readonly multiTenant?: boolean;
  readonly silentSourceMinutes?: number;
  /** Wraps or replaces the parts before the runner reads them. */
  readonly arm?: (parts: Parts) => void;
}

export type Parts = ReturnType<typeof partsOn>;

export function partsOn(db: any, multiTenant = false) {
  const access = testAccess();
  // What the app's typed bus does for an event: one row in the outbox, on the publisher's transaction.
  // The typed bus stamps the routing metadata `domain_events` checks for.
  const bus = new DrizzleEventBus(db, access);
  const publisher = {
    publish: (type: string, aggregateId: string, payload: Record<string, unknown>, opts: any = {}) =>
      bus.publish(
        { id: randomUUID(), type, aggregateId, aggregateType: 'ticket', payload, occurredAt: new Date(), metadata: { pool: 'events_change', direction: 'change', ...opts.metadata } },
        opts.tx,
      ),
  };
  return {
    access,
    publisher,
    cursors: new PostgresCursorStore(db, multiTenant),
    differ: new DeepEqualDiffer<any>(),
    runs: new RunsInHand(),
    sink: new TicketSink(new TicketRepository(db), PROVIDER) as any,
    recorder: new DrizzleIntegrationRunRecorder(db, multiTenant) as any,
    emitter: new TicketChangeEmitter(publisher as any) as any,
  };
}

/** A sink over an entity with custom fields: each record's title is its name, and its `stage` field. */
export function dossierSink(db: any) {
  const values = new FieldValueService(new FieldValueRepository(db), new AttributeDefinitionRepository(db));
  const dossiers = new DossierRepository(db, values);
  return {
    // Custom fields: the sink reprojects them, so the record's `title` alone is compared.
    compares: { externalId: 'not_compared', title: 'value', amount: 'not_compared' } as const,
    findByExternalId: async (_userId: string, _externalId: string) => null,
    upsertByExternalId: (userId: string, record: Ticket, provider: string, tx: any) =>
      dossiers.integrationUpsertOne({ externalId: record.externalId, name: record.title, userId, fields: { stage: record.title } } as any, provider, tx),
    deleteByExternalId: (_userId: string, externalId: string, tx: any) => dossiers.deleteByExternalId(externalId, PROVIDER, tx),
  };
}

/** One runner; `run` imports the changes a source gives past the subscription's cursor. */
export function runnerOf(changes: TicketChange[], options: Options = {}) {
  const parts = partsOn(options.db ?? getTestDb(), options.multiTenant ?? false);
  options.arm?.(parts);
  const runner = new IntegrationRunner<any>({
    ...parts,
    multiTenant: options.multiTenant,
    silentSourceMinutes: options.silentSourceMinutes,
    source: {
      label: 'tickets',
      async *listChanges(_subscription: unknown, cursor: any) {
        let given = 0;
        for (const next of changes.filter((c) => c.cursor.at > (cursor?.at ?? -1))) {
          await options.before?.(given);
          if (given++ === options.breakAfter) throw new Error('session expired');
          yield next as any;
        }
      },
    },
  });
  return (id: string) =>
    runner.execute({
      subscription: { id, domain: 'ticket' },
      userId: randomUUID(),
      provider: PROVIDER,
      direction: 'inbound',
      action: 'poll',
      tenantId: options.tenantId === undefined ? null : options.tenantId,
    });
}

/** A point a run waits at: `at()` in the run, `reached` once it is there, `open()` to let it go on. */
export function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return { reached, open, at: () => (arrive(), opened) };
}

export const runs = (id: string) =>
  rows(`SELECT id, status, error, cursor_after, lease_until FROM integration_runs WHERE subscription_id = '${id}' ORDER BY started_at`);
/** As if the dead run's lease had run out: the next start takes over at once (SYNC-LOCK-1). */
export const endLeases = () => rows(`UPDATE integration_runs SET lease_until = clock_timestamp() WHERE status = 'running'`);
export const cursorOf = async (id: string) => (await rows(`SELECT cursor FROM integration_subscriptions WHERE id = '${id}'`))[0].cursor;

export const sync = (id: string, changes: TicketChange[], options: Options = {}) => runnerOf(changes, options)(id);

export const tickets = () => rows('SELECT external_id, title, amount, deleted_at FROM tickets ORDER BY external_id');
export const events = async () => (await rows('SELECT type FROM domain_events')).map((r) => r.type).sort();
/** `ticket_created t-1`, one for each event. */
export const eventsByRecord = async () =>
  (await rows(`SELECT type, payload->>'externalId' AS id FROM domain_events`)).map((r) => `${r.type} ${r.id}`).sort();
export const items = (runId: string) =>
  rows(`SELECT external_id, operation, status, error FROM integration_run_items WHERE integration_run_id = '${runId}' ORDER BY external_id, created_at`);
