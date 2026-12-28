/**
 * Unit tests for MemoryRunRecorder.listRecent (OBS-4).
 *
 * Pure `bun:test` — covers the read projection introduced in OBS-4 against
 * the memory backend. The write-path paths (`startRun`, `recordItem`,
 * `completeRun`) are exercised elsewhere; this suite focuses on
 * `listRecent` + the seedable `subscriptions` side-map.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { MemoryRunRecorder } from '../../../../runtime/subsystems/integration/integration-run-recorder.memory-backend';
import type { IIntegrationRunRecorder } from '../../../../runtime/subsystems/integration/integration-run-recorder.protocol';

async function seedRun(
  recorder: MemoryRunRecorder,
  subscriptionId: string,
  startedAtMs: number,
  options: {
    recordsProcessed?: number;
    status?: 'running' | 'success' | 'no_changes' | 'failed';
    tenantId?: string | null;
  } = {},
): Promise<string> {
  const { id } = await recorder.startRun({
    subscriptionId,
    direction: 'inbound',
    action: 'poll',
    tenantId: options.tenantId ?? null,
  }, async () => null);
  const run = recorder.runs.get(id);
  if (!run) throw new Error(`seedRun: missing run ${id}`);
  run.startedAt = new Date(startedAtMs);
  // A seeded run has ended unless the test says `running`: a subscription has one open run at most.
  run.status = options.status ?? 'success';
  if (options.status && options.status !== 'running') {
    run.status = options.status;
    run.recordsProcessed = options.recordsProcessed ?? 0;
    run.completedAt = new Date(startedAtMs + 1000);
  }
  return id;
}

describe('MemoryRunRecorder.listRecent', () => {
  let recorder: MemoryRunRecorder;

  beforeEach(() => {
    recorder = new MemoryRunRecorder();
  });

  describe('contract conformance', () => {
    it('implements IIntegrationRunRecorder structurally', () => {
      const asPort: IIntegrationRunRecorder = recorder;
      expect(typeof asPort.listRecent).toBe('function');
    });
  });

  describe('empty state', () => {
    it('returns [] when no runs have been started', async () => {
      expect(await recorder.listRecent(10)).toEqual([]);
    });

    it('returns [] when filter matches nothing', async () => {
      await seedRun(recorder, 'sub-a', 1_000);
      expect(await recorder.listRecent(10, 'sub-missing')).toEqual([]);
    });
  });

  describe('a lost position (SYNC-DELETE-1)', () => {
    it('is kept as text a column takes, and `null` for a run that had none', async () => {
      const end = { status: 'failed' as const, recordsFound: 0, recordsProcessed: 0, cursorAfter: null, durationMs: 1 };
      const lost = await recorder.startRun({ subscriptionId: 'sub-a', direction: 'inbound', action: 'poll' }, async () => null);
      await recorder.completeRun(lost.id, { ...end, positionLost: '410\u0000gone' });
      const [row] = await recorder.listRecent(1);
      expect(row!.positionLost).not.toContain('\u0000');
      expect(row!.positionLost).toContain('gone');

      const plain = await recorder.startRun({ subscriptionId: 'sub-b', direction: 'inbound', action: 'poll' }, async () => null);
      await recorder.completeRun(plain.id, end);
      expect((await recorder.listRecent(1, 'sub-b'))[0]!.positionLost).toBeNull();
    });
  });

  describe('ordering + limit', () => {
    it('orders by startedAt DESC', async () => {
      await seedRun(recorder, 'sub-a', 3_000);
      await seedRun(recorder, 'sub-a', 1_000);
      await seedRun(recorder, 'sub-a', 2_000);

      const rows = await recorder.listRecent(10);
      expect(rows.map((r) => r.startedAt.getTime())).toEqual([
        3_000, 2_000, 1_000,
      ]);
    });

    it('truncates to `limit`', async () => {
      await seedRun(recorder, 'sub-a', 1_000);
      await seedRun(recorder, 'sub-a', 2_000);
      await seedRun(recorder, 'sub-a', 3_000);

      const rows = await recorder.listRecent(2);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.startedAt.getTime()).toBe(3_000);
      expect(rows[1]?.startedAt.getTime()).toBe(2_000);
    });
  });

  describe('subscription filter', () => {
    it('filters by subscriptionId when provided', async () => {
      await seedRun(recorder, 'sub-a', 1_000);
      await seedRun(recorder, 'sub-b', 2_000);
      await seedRun(recorder, 'sub-a', 3_000);

      const rows = await recorder.listRecent(10, 'sub-a');
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.subscriptionId === 'sub-a')).toBe(true);
    });

    it('returns all subscriptions when filter is omitted', async () => {
      await seedRun(recorder, 'sub-a', 1_000);
      await seedRun(recorder, 'sub-b', 2_000);
      const rows = await recorder.listRecent(10);
      expect(rows).toHaveLength(2);
    });
  });

  describe('tenantId parameter', () => {
    it('lists only the tenant it is given, and every run when given none', async () => {
      await seedRun(recorder, 'sub-a', 1_000, { tenantId: 'tenant-a' });
      await seedRun(recorder, 'sub-a', 2_000, { tenantId: 'tenant-b' });

      const rowsA = await recorder.listRecent(10, undefined, 'tenant-a');
      expect(rowsA.map((r) => r.tenantId)).toEqual(['tenant-a']);
      expect(await recorder.listRecent(10)).toHaveLength(2);
      await seedRun(recorder, 'sub-a', 3_000, { tenantId: null });
      expect((await recorder.listRecent(10, undefined, null)).map((r) => r.tenantId)).toEqual([null]);
    });

    it('with multiTenant on, a list that names no tenant throws, as the Drizzle one does', async () => {
      const strict = new MemoryRunRecorder(true);
      await expect(strict.listRecent(10)).rejects.toThrow("Missing tenantId for integration operation 'listRecent'");
      expect(await strict.listRecent(10, undefined, null)).toEqual([]);
    });
  });

  describe('connectionId resolution via subscriptions side-map', () => {
    it('returns empty string when no subscription metadata has been seeded', async () => {
      await seedRun(recorder, 'sub-a', 1_000);
      const [row] = await recorder.listRecent(10);
      expect(row?.connectionId).toBe('');
    });

    it('returns the seeded connectionId when the subscription is populated', async () => {
      recorder.subscriptions.set('sub-a', {
        connectionId: 'int-1',
        adapter: 'salesforce',
        domain: 'opportunity',
        externalRef: null,
        updatedAt: new Date(500),
      });
      await seedRun(recorder, 'sub-a', 1_000);

      const [row] = await recorder.listRecent(10);
      expect(row?.connectionId).toBe('int-1');
    });
  });

  describe('IntegrationRunSummary shape', () => {
    it('projects run into the documented summary shape', async () => {
      recorder.subscriptions.set('sub-a', {
        connectionId: 'int-1',
        adapter: 'salesforce',
        domain: 'opportunity',
        externalRef: 'ref-x',
        updatedAt: new Date(500),
      });
      const id = await seedRun(recorder, 'sub-a', 1_000, {
        status: 'success',
        recordsProcessed: 7,
        tenantId: 'tenant-a',
      });

      const [row] = await recorder.listRecent(10);
      expect(row).toEqual({
        id,
        subscriptionId: 'sub-a',
        connectionId: 'int-1',
        status: 'success',
        startedAt: new Date(1_000),
        completedAt: new Date(2_000),
        recordsProcessed: 7,
        positionLost: null,
        tenantId: 'tenant-a',
      });
    });
  });

  describe('clear', () => {
    it('resets runs, items, and subscriptions together', async () => {
      recorder.subscriptions.set('sub-a', {
        connectionId: 'int-1',
        adapter: 'salesforce',
        domain: 'opportunity',
        externalRef: null,
        updatedAt: new Date(500),
      });
      await seedRun(recorder, 'sub-a', 1_000);

      recorder.clear();

      expect(recorder.runs.size).toBe(0);
      expect(recorder.items.size).toBe(0);
      expect(recorder.subscriptions.size).toBe(0);
      expect(await recorder.listRecent(10)).toEqual([]);
    });
  });
});
