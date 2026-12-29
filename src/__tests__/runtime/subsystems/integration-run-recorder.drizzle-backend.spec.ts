/**
 * Unit tests for DrizzleIntegrationRunRecorder (SYNC-4).
 *
 * Pure bun:test with `drizzle-orm/pg-proxy` — no Postgres, no Docker.
 *
 * Param shapes under Drizzle 1.0: the pg codec system hands `jsonb` bind
 * params to the driver callback as the **raw JS object** (0.45 pre-stringified
 * them via the column's `mapToDriverValue`). `pg` does that serialization
 * itself, so the object is the real wire contract — assert on the value, not
 * on a substring of a string. `Date` params are still stringified to ISO by
 * pg-proxy. See docs/specs/DRZ-2.md §A6.
 *
 * Covers:
 *   - `startRun` INSERTs integration_runs row and returns the generated id
 *   - `recordItem` runs FieldDiffSchema.parse BEFORE the DB call — a
 *     malformed changedFields throws before any INSERT fires (ADR-0003
 *     contract enforcement)
 *   - `completeRun` UPDATEs the run row with terminal status + counts
 *   - multi-tenant strict enforcement on startRun + recordItem
 *   - single-tenant mode ignores tenantId
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { ZodError } from 'zod';
import type { DrizzleClient } from '../../../../runtime/types/drizzle';
import { DrizzleIntegrationRunRecorder } from '../../../../runtime/subsystems/integration/integration-run-recorder.drizzle-backend';
import { IntegrationRunLostError, MissingTenantIdError } from '../../../../runtime/subsystems/integration/integration-errors';

interface Captured {
  sql: string;
  params: unknown[];
  method: string;
}

function makeCapturingDb(
  response: { rows: unknown[][] } | { rows: unknown[] },
) {
  const captures: Captured[] = [];
  const db = drizzle(async (sql, params, method) => {
    captures.push({ sql, params, method });
    // The start of a run asks whether another is running: none, whatever the test answers elsewhere.
    if (sql.startsWith('select "id", "started_at"')) return { rows: [] };
    return response as { rows: unknown[] };
  });
  // The proxy driver has no transactions: the start's statements run one after another here, on the same capture.
  Object.assign(db, { transaction: (work: (tx: unknown) => unknown) => work(db) });
  return { db: db as unknown as DrizzleClient, captures };
}

/** The subscription's cursor, as the runner reads it inside the start. */
const readCursor = (cursor: unknown = null) => () => Promise.resolve(cursor);
const inserted = (captures: Captured[]) => captures.find((c) => c.sql.startsWith('insert'))!;

const RUN_UUID = '11111111-1111-1111-1111-111111111111';

describe('DrizzleIntegrationRunRecorder — single-tenant', () => {
  let recorder: DrizzleIntegrationRunRecorder;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({
      rows: [[RUN_UUID]] as unknown[][],
    }));
    recorder = new DrizzleIntegrationRunRecorder(db);
  });

  describe('startRun', () => {
    it('INSERTs into integration_runs and returns the id', async () => {
      const result = await recorder.startRun({
        subscriptionId: 'sub-1',
        direction: 'inbound',
        action: 'poll',
      }, readCursor());

      expect(result.id).toBe(RUN_UUID);
      expect(captures.map((c) => c.sql.split(' ')[0])).toEqual(['set', 'update', 'select', 'insert']);
      const { sql, params } = inserted(captures);
      expect(sql).toContain('clock_timestamp()');
      expect(sql.toLowerCase()).toContain('insert');
      expect(sql).toContain('"integration_runs"');
      expect(sql.toLowerCase()).toContain('returning');
      // Non-nullable column values bound.
      expect(params).toContain('sub-1');
      expect(params).toContain('inbound');
      expect(params).toContain('poll');
      expect(params).toContain('running');
    });

    it('passes cursor_before through when provided', async () => {
      await recorder.startRun({
        subscriptionId: 'sub-1',
        direction: 'inbound',
        action: 'poll',
      }, readCursor({ systemModstamp: '2026-04-21' }));
      const { params } = inserted(captures);
      // cursor_before is jsonb: bound as the object itself under 1.0.
      expect(params).toContainEqual({ systemModstamp: '2026-04-21' });
    });

    it('throws when INSERT RETURNING produces no rows (driver misbehavior)', async () => {
      ({ db, captures } = makeCapturingDb({ rows: [] }));
      recorder = new DrizzleIntegrationRunRecorder(db);

      await expect(
        recorder.startRun({
          subscriptionId: 'sub-1',
          direction: 'inbound',
          action: 'poll',
        }, readCursor()),
      ).rejects.toThrow(/RETURNING produced no id/);
    });
  });

  describe('recordItem', () => {
    beforeEach(() => {
      ({ db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] }));
      recorder = new DrizzleIntegrationRunRecorder(db);
    });

    it('INSERTs a row with valid changedFields', async () => {
      await recorder.recordItem({
        integrationRunId: RUN_UUID,
        entityType: 'opportunity',
        externalId: 'ext-1',
        operation: 'updated',
        status: 'success',
        changedFields: { amount: { from: 100, to: 120 } },
      });

      expect(captures).toHaveLength(1);
      const [{ sql, params }] = captures;
      expect(sql.toLowerCase()).toContain('insert');
      expect(sql).toContain('"integration_run_items"');
      expect(params).toContain(RUN_UUID);
      expect(params).toContain('opportunity');
      expect(params).toContain('ext-1');
      expect(params).toContain('updated');
      expect(params).toContain('success');
      // changed_fields is jsonb: bound as the FieldDiff object itself.
      expect(params).toContainEqual({ amount: { from: 100, to: 120 } });
    });

    it('rejects malformed changedFields BEFORE the DB call (ADR-0003)', async () => {
      await expect(
        recorder.recordItem({
          integrationRunId: RUN_UUID,
          entityType: 'opportunity',
          externalId: 'ext-1',
          operation: 'updated',
          status: 'success',
          // Not the {from, to} shape.
          changedFields: { amount: 'not-an-object' } as unknown as Record<
            string,
            { from: unknown; to: unknown }
          >,
        }),
      ).rejects.toBeInstanceOf(ZodError);

      // No INSERT fired — parse threw before the await reached the db.
      expect(captures).toHaveLength(0);
    });

    it('accepts empty-object changedFields for noop/skipped items', async () => {
      await recorder.recordItem({
        integrationRunId: RUN_UUID,
        entityType: 'opportunity',
        externalId: 'ext-1',
        operation: 'noop',
        status: 'success',
        changedFields: {},
      });
      expect(captures).toHaveLength(1);
      const [{ params }] = captures;
      expect(params).toContain('noop');
    });
  });

  describe('completeRun', () => {
    beforeEach(() => {
      ({ db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] }));
      recorder = new DrizzleIntegrationRunRecorder(db);
    });

    it('UPDATEs integration_runs with terminal status + counts + duration', async () => {
      await recorder.completeRun(RUN_UUID, {
        status: 'success',
        recordsFound: 10,
        recordsProcessed: 9,
        cursorAfter: { systemModstamp: '2026-04-21T13:00:00Z' },
        durationMs: 1234,
      });

      expect(captures).toHaveLength(1);
      const [{ sql, params }] = captures;
      expect(sql.toLowerCase()).toContain('update');
      expect(sql).toContain('"integration_runs"');
      expect(sql).toContain('"status"');
      expect(sql).toContain('"records_found"');
      expect(sql).toContain('"records_processed"');
      expect(sql).toContain('"cursor_after"');
      expect(sql).toContain('"duration_ms"');
      expect(sql).toContain('"completed_at"');

      expect(params).toContain('success');
      expect(params).toContain(10);
      expect(params).toContain(9);
      expect(params).toContain(1234);
      expect(params).toContain(RUN_UUID);
    });

    it('passes error string through when provided', async () => {
      await recorder.completeRun(RUN_UUID, {
        status: 'failed',
        recordsFound: 1,
        recordsProcessed: 0,
        cursorAfter: null,
        durationMs: 50,
        error: 'session expired',
      });
      const [{ params }] = captures;
      expect(params).toContain('failed');
      expect(params).toContain('session expired');
    });
  });
});

describe('DrizzleIntegrationRunRecorder — multi-tenant', () => {
  let recorder: DrizzleIntegrationRunRecorder;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({
      rows: [[RUN_UUID]] as unknown[][],
    }));
    recorder = new DrizzleIntegrationRunRecorder(db, true);
  });

  describe('startRun — strict tenancy', () => {
    it('throws MissingTenantIdError when tenantId is omitted', async () => {
      await expect(
        recorder.startRun({
          subscriptionId: 'sub-1',
          direction: 'inbound',
          action: 'poll',
        }, readCursor()),
      ).rejects.toBeInstanceOf(MissingTenantIdError);
      expect(captures).toHaveLength(0);
    });

    it('takes null: a run for the rows that belong to none', async () => {
      await recorder.startRun({ subscriptionId: 'sub-1', direction: 'inbound', action: 'poll', tenantId: null }, readCursor());
      expect(inserted(captures).params).toContain('running');
    });

    it('accepts a valid tenantId and binds it as a param', async () => {
      await recorder.startRun({
        subscriptionId: 'sub-1',
        direction: 'inbound',
        action: 'poll',
        tenantId: 'tenant-a',
      }, readCursor());
      const { params } = inserted(captures);
      expect(params).toContain('tenant-a');
    });
  });

  describe('recordItem — strict tenancy', () => {
    it('throws MissingTenantIdError when tenantId is omitted', async () => {
      ({ db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] }));
      recorder = new DrizzleIntegrationRunRecorder(db, true);

      await expect(
        recorder.recordItem({
          integrationRunId: RUN_UUID,
          entityType: 'opportunity',
          externalId: 'ext-1',
          operation: 'updated',
          status: 'success',
          changedFields: {},
        }),
      ).rejects.toBeInstanceOf(MissingTenantIdError);
      expect(captures).toHaveLength(0);
    });

    it('accepts a valid tenantId and binds it', async () => {
      ({ db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] }));
      recorder = new DrizzleIntegrationRunRecorder(db, true);

      await recorder.recordItem({
        integrationRunId: RUN_UUID,
        entityType: 'opportunity',
        externalId: 'ext-1',
        operation: 'updated',
        status: 'success',
        changedFields: {},
        tenantId: 'tenant-a',
      });
      const [{ params }] = captures;
      expect(params).toContain('tenant-a');
    });
  });

  describe('completeRun — does NOT re-check tenancy', () => {
    it('trusts the run id and fires the UPDATE without tenant guard', async () => {
      // completeRun takes a run id from startRun (which already enforced
      // tenancy); forcing another check here would require threading
      // tenantId through every call path. The run id is a uuid and not
      // guessable cross-tenant.
      ({ db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] }));
      recorder = new DrizzleIntegrationRunRecorder(db, true);

      await recorder.completeRun(RUN_UUID, {
        status: 'success',
        recordsFound: 1,
        recordsProcessed: 1,
        cursorAfter: null,
        durationMs: 10,
      });

      expect(captures).toHaveLength(1);
    });
  });
});

describe('DrizzleIntegrationRunRecorder.listRecent (OBS-4) — single-tenant', () => {
  let recorder: DrizzleIntegrationRunRecorder;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({ rows: [] }));
    recorder = new DrizzleIntegrationRunRecorder(db);
  });

  it('returns [] when no runs exist', async () => {
    expect(await recorder.listRecent(10)).toEqual([]);
    expect(captures).toHaveLength(1);
  });

  it('JOINs integration_runs against integration_subscriptions and SELECTs connection_id', async () => {
    await recorder.listRecent(5);
    expect(captures).toHaveLength(1);
    const [{ sql }] = captures;
    expect(sql.toLowerCase()).toContain('select');
    expect(sql).toContain('"integration_runs"');
    expect(sql).toContain('"integration_subscriptions"');
    expect(sql.toLowerCase()).toContain('join');
    expect(sql).toContain('"connection_id"');
    // ORDER BY started_at DESC LIMIT.
    expect(sql.toLowerCase()).toContain('order by');
    expect(sql.toLowerCase()).toContain('desc');
    expect(sql.toLowerCase()).toContain('limit');
  });

  it('does not include records_processed from a correlated subquery — reads the column directly', async () => {
    await recorder.listRecent(5);
    const [{ sql }] = captures;
    expect(sql).toContain('"records_processed"');
    // No nested `select count` — we read the denormalized column.
    expect(sql.toLowerCase()).not.toContain('count(');
  });

  it('binds subscriptionId when provided', async () => {
    await recorder.listRecent(5, 'sub-1');
    const [{ sql, params }] = captures;
    expect(params).toContain('sub-1');
    // Filter lands on integration_runs.subscription_id (the FK), not the join target id.
    expect(sql).toContain('"subscription_id"');
  });

  it('null lists only the runs with no tenant, though multi-tenant mode is off', async () => {
    await recorder.listRecent(5, undefined, null);
    expect(captures[0]!.sql.toLowerCase().split(' where ')[1]).toContain('"tenant_id" is null');
  });

  it('lists only the tenant it is given, though multi-tenant mode is off', async () => {
    await recorder.listRecent(5, undefined, 'tenant-a');
    const [{ sql, params }] = captures;
    expect(sql.toLowerCase().split('where')[1]).toContain('tenant_id');
    expect(params).toContain('tenant-a');
  });
});

describe('DrizzleIntegrationRunRecorder.listRecent (OBS-4) — multi-tenant', () => {
  let recorder: DrizzleIntegrationRunRecorder;
  let captures: Captured[];
  let db: DrizzleClient;

  beforeEach(() => {
    ({ db, captures } = makeCapturingDb({ rows: [] }));
    recorder = new DrizzleIntegrationRunRecorder(db, true);
  });

  it('throws MissingTenantIdError when tenantId is omitted', async () => {
    await expect(recorder.listRecent(5)).rejects.toBeInstanceOf(
      MissingTenantIdError,
    );
    expect(captures).toHaveLength(0);
  });

  it('null lists the runs with no tenant', async () => {
    await recorder.listRecent(5, undefined, null);
    expect(captures[0]!.sql.toLowerCase().split(' where ')[1]).toContain('"tenant_id" is null');
  });

  it('binds tenantId into the WHERE clause', async () => {
    await recorder.listRecent(5, undefined, 'tenant-a');
    expect(captures).toHaveLength(1);
    const [{ sql, params }] = captures;
    expect(sql.toLowerCase()).toContain('tenant_id');
    expect(params).toContain('tenant-a');
  });

  it('combines subscriptionId + tenantId filters', async () => {
    await recorder.listRecent(5, 'sub-1', 'tenant-a');
    const [{ params }] = captures;
    expect(params).toContain('sub-1');
    expect(params).toContain('tenant-a');
  });
});

describe('DrizzleIntegrationRunRecorder — multiTenant constructor default', () => {
  it('defaults multiTenant to false when the token is not provided', async () => {
    const { db, captures } = makeCapturingDb({
      rows: [[RUN_UUID]] as unknown[][],
    });
    const recorder = new DrizzleIntegrationRunRecorder(db, undefined);

    // No tenantId in input, no throw — single-tenant is the default.
    await recorder.startRun({
      subscriptionId: 'sub-1',
      direction: 'inbound',
      action: 'poll',
    }, readCursor());
    expect(inserted(captures).params).toContain('sub-1');
  });
});

describe('DrizzleIntegrationRunRecorder — the lease (SYNC-LOCK-1)', () => {
  const noRows = () => new DrizzleIntegrationRunRecorder(makeCapturingDb({ rows: [] }).db);

  it('a log row is inserted from the run, only while it is running, sharing its row', async () => {
    const { db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] });
    await new DrizzleIntegrationRunRecorder(db).recordItem({
      integrationRunId: RUN_UUID, entityType: 'opportunity', externalId: 'ext-1', operation: 'noop', status: 'success', changedFields: {},
    });
    const [{ sql, params }] = captures;
    expect(sql).toContain('from "integration_runs" where');
    expect(sql).toContain('for share');
    expect(params).toContain('running');
  });

  it('no row added, or closed: the run is lost', async () => {
    await expect(
      noRows().recordItem({ integrationRunId: RUN_UUID, entityType: 'o', externalId: 'e', operation: 'noop', status: 'success', changedFields: {} }),
    ).rejects.toBeInstanceOf(IntegrationRunLostError);
    await expect(
      noRows().completeRun(RUN_UUID, { status: 'success', recordsFound: 0, recordsProcessed: 0, cursorAfter: null, durationMs: 1 }),
    ).rejects.toBeInstanceOf(IntegrationRunLostError);
    expect(await noRows().renewRun(RUN_UUID)).toBe(false);
  });
});

describe('DrizzleIntegrationRunRecorder — the end (SYNC-LOCK-1)', () => {
  it('saves the cursor on the transaction, before it closes the run', async () => {
    const { db, captures } = makeCapturingDb({ rows: [[RUN_UUID]] as unknown[][] });
    let statementsBefore = -1;
    let given: unknown;
    await new DrizzleIntegrationRunRecorder(db).completeRun(
      RUN_UUID,
      { status: 'success', recordsFound: 1, recordsProcessed: 1, cursorAfter: null, durationMs: 1 },
      async (tx) => {
        statementsBefore = captures.length;
        given = tx;
      },
    );
    expect([statementsBefore, given === db, captures.length]).toEqual([0, true, 1]);
  });
});
