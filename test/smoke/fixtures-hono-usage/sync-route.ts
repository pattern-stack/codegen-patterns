/**
 * A route of the app's own that syncs (SYNC-LOCK-1), for the check that a stop ends a run a request holds open: copied
 * into the smoke project's `src/`, and put around `createApp`'s app in the `main.ts` that `project init` writes. The run
 * takes the composed `integration` system, with the memory cursor store and run log (no database). Its source gives one
 * record, then waits until the app is stopping (or 3 seconds, so that a run nobody asks to stop goes on and shows
 * itself) before the second. The stopped run is thrown, and a route of the app's own answers it as any `AppError`.
 */
import type { Hono } from 'hono';

import type { App } from './compose';
import { systemActor } from './shared/base-classes/tenant-context';
import { errorBody } from './shared/errors';
import {
  AppIsStoppingError,
  IntegrationRunner,
  MemoryCursorStore,
  MemoryRunRecorder,
  type IChangeSource,
  type IIntegrationSink,
} from './shared/subsystems/integration/core';

type Row = { externalId: string };

export function withSyncNow(app: App, http: Hono): Hono {
  const substrate = app.system('integration');
  const change = (externalId: string, at: number) => ({ externalId, operation: 'created' as const, record: { externalId }, cursor: { at }, source: 'poll' as const });
  const source: IChangeSource<Row> = {
    label: 'sync-now',
    async *listChanges() {
      yield change('a', 1);
      console.log('sync: waiting');
      for (let waited = 0; !substrate.runs.asked && waited < 3000; waited += 20) await new Promise((r) => setTimeout(r, 20));
      yield change('b', 2);
    },
  };
  const sink: IIntegrationSink<Row> = {
    compares: { externalId: 'not_compared' },
    findByExternalId: async () => null,
    upsertByExternalId: async (_userId, record) => ({ id: record.externalId, saved: record }),
    softDeleteByExternalId: async () => null,
  };
  const runner = new IntegrationRunner<Row>({ ...substrate, cursors: new MemoryCursorStore(), recorder: new MemoryRunRecorder(), source, sink });
  http.post('/sync-now', async (c) => {
    try {
      return c.json(
        await substrate.access.runAs(systemActor(null), () =>
          runner.execute({ subscription: { id: 's-1', domain: 'thing' }, userId: 'smoke', provider: 'smoke', direction: 'inbound', action: 'manual', tenantId: null }),
        ),
      );
    } catch (error) {
      if (error instanceof AppIsStoppingError) return c.json(errorBody(error), error.status);
      throw error;
    }
  });
  return http;
}
