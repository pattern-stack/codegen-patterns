/**
 * The lease a run holds on its own row (SYNC-LOCK-1): `integration_runs.lease_until`, renewed while the run goes on.
 * Another start of the subscription is refused until it ends.
 */

/**
 * How long a lease lasts and how often it is renewed. Not an option of an app's and not exported from the subsystem:
 * a test sets it, in its own process.
 */
export const RUN_TIMING = { leaseSeconds: 30, renewMs: 10_000 };

/** A run whose source has given nothing for this long stops renewing (`integration.silent_source_minutes`). */
export const SILENT_SOURCE_MINUTES = 15;

export interface RunLeaseParts {
  /** Renews the lease. `false`: the run is closed. */
  readonly renew: () => Promise<boolean>;
  readonly silentSourceMinutes: number;
  /** A renewal failed. The next one makes up for it. */
  readonly onFailure: (error: unknown) => void;
  /** The source has been silent too long, once for each silence. */
  readonly onSilent: () => void;
}

/** One run's timer. The next renewal is set when the last one has answered, so they don't pile up on a busy pool. */
export class RunLease {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private closed = false;
  private silent = false;
  /** When the source last gave a record, by the process's monotonic clock: a length of time, not a time of day. */
  private heardAt = performance.now();

  constructor(private readonly parts: RunLeaseParts) {
    this.schedule();
  }

  /** A renewal found the run closed. */
  get lost(): boolean {
    return this.closed;
  }

  /** The source gave a record. */
  heard(): void {
    this.heardAt = performance.now();
    this.silent = false;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped || this.closed) return;
    this.timer = setTimeout(() => void this.tick(), RUN_TIMING.renewMs);
  }

  private async tick(): Promise<void> {
    if (performance.now() - this.heardAt > this.parts.silentSourceMinutes * 60_000) {
      if (!this.silent) this.parts.onSilent();
      this.silent = true;
    } else {
      try {
        const open = await this.parts.renew();
        // A run that has ended since has closed itself.
        if (!open && !this.stopped) this.closed = true;
      } catch (error) {
        if (!this.stopped) this.parts.onFailure(error);
      }
    }
    this.schedule();
  }
}
