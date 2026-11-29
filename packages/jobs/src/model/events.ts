import type { CallKind } from './calls.ts';
import type { PauseReason, Spend } from './run.ts';
import type { Counts, Speculation, WaitKind } from './step-state.ts';

/**
 * The fixed list of events a run emits. Every event carries ids and counts, never content: no item text, no
 * prompts, no inputs or outputs, and an error only by its type.
 */
interface Base {
  runId: string;
  jobKey: string;
  jobVersion: string;
  tenantId: string;
  at: Date;
}

interface StepBase extends Base {
  step: string;
  attempt: number;
}

export type RunEvent =
  | (Base & { type: 'run.started' })
  | (Base & { type: 'run.paused'; reason: PauseReason })
  | (Base & { type: 'run.resumed' })
  | (Base & { type: 'run.completed' })
  | (Base & { type: 'run.failed'; errorType: string })
  | (Base & { type: 'run.canceled' });

export type StepEvent =
  | (StepBase & { type: 'step.started' })
  /** Done over total moved; throttled. */
  | (StepBase & { type: 'step.progress'; counts: Counts })
  | (StepBase & {
      type: 'step.completed';
      counts: Counts;
      speculation: Speculation | null;
    })
  | (StepBase & { type: 'step.failed'; errorType: string })
  /** A map step with no items. */
  | (StepBase & { type: 'step.skipped' })
  /** A step, or one chunk of a map step (`chunk`), retried after a transient failure. */
  | (StepBase & {
      type: 'step.retried';
      errorType: string;
      chunk: number | null;
    })
  /** A step parked: on what (by kind and name, never content), and when it looks again. */
  | (StepBase & {
      type: 'step.waiting';
      waitKind: WaitKind;
      waitName: string;
      wakeAt: Date | null;
    })
  /** A parked step's wait settled, and it carries on. */
  | (StepBase & { type: 'step.woke'; waitKind: WaitKind; waitName: string })
  /** A signal settled the step's wait (`waitName`, the signal); by a timeout's value when `byTimeout`. Never the value. */
  | (StepBase & {
      type: 'step.signaled';
      waitKind: 'signal';
      waitName: string;
      byTimeout: boolean;
    });

/** One item failed for good; successes are counted, not each announced. */
export type ItemEvent = StepBase & {
  type: 'item.failed';
  key: string;
  errorType: string;
};

/** A children step's child: started in its slot, and ended (its error type when it failed or was canceled). */
export type ChildEvent =
  | (StepBase & { type: 'child.started'; childKey: string; childRunId: string })
  | (StepBase & {
      type: 'child.ended';
      childKey: string;
      childRunId: string;
      errorType: string | null;
    });

/**
 * A remembered call (J-3 §1.1): recorded once, with its spend, or replayed from its record on a later attempt. By its
 * id and kind only, never its content.
 */
export type CallEvent =
  | (StepBase & {
      type: 'call.recorded';
      callId: string;
      callKind: CallKind;
      spend: Partial<Spend> | null;
    })
  | (StepBase & { type: 'call.replayed'; callId: string; callKind: CallKind });

export type JobEvent = RunEvent | StepEvent | ItemEvent | ChildEvent | CallEvent;
export type JobEventType = JobEvent['type'];

export const JOB_EVENT_TYPES = [
  'run.started',
  'run.paused',
  'run.resumed',
  'run.completed',
  'run.failed',
  'run.canceled',
  'step.started',
  'step.progress',
  'step.completed',
  'step.failed',
  'step.skipped',
  'step.retried',
  'step.waiting',
  'step.woke',
  'step.signaled',
  'child.started',
  'child.ended',
  'item.failed',
  'call.recorded',
  'call.replayed',
] as const satisfies readonly JobEventType[];
// Every event type is listed: a new one fails to compile here until it is.
true satisfies [Exclude<JobEventType, (typeof JOB_EVENT_TYPES)[number]>] extends [never] ? true : never;
