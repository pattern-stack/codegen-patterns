/**
 * The runs a process has in hand (SYNC-LOCK-1), so that stopping the app can end them: one for the app, a part of the
 * integration substrate. Nest asks from `onModuleDestroy`; a pattern-stack app from `app.stop()` and, for a run a
 * request holds open, from `createApp`'s `stopping` signal.
 */
import { AppIsStoppingError } from './integration-errors';

export class RunsInHand {
  private readonly runs = new Set<Promise<unknown>>();
  private stopping = false;

  /** Whether the app is stopping: a run ends before its next record, and no new one starts. */
  get asked(): boolean {
    return this.stopping;
  }

  /** Asks every run in hand to end, without waiting for it. */
  ask(): void {
    this.stopping = true;
  }

  /** Asks, and waits for the runs in hand. A run waiting for its source ends when the source answers. */
  async stop(): Promise<void> {
    this.ask();
    await Promise.allSettled(this.runs);
  }

  /** Holds a run while it goes. Refused once the app is stopping (`AppIsStoppingError`), and then it is not begun. */
  async hold<R>(subscriptionId: string, run: () => Promise<R>): Promise<R> {
    if (this.stopping) throw new AppIsStoppingError(subscriptionId);
    const running = run();
    this.runs.add(running);
    try {
      return await running;
    } finally {
      this.runs.delete(running);
    }
  }
}
