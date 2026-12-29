import { createHash } from 'node:crypto';
import { type Proof, REPORT_WINDOW, Report } from './copy/report.ts';
import { MAX_PAGE } from './create-file-store.ts';
import { BadOptionError, FileExistsError, FileNotFoundError, FileStoreError, StoreUnavailableError } from './errors.ts';
import type { FileFacts, FileStore, ListedFile, OpenFile, PassedOver } from './file-store.ts';

/** What can become of a file, how it is said, and whether the source's file is then in the target as it should be. */
export const OUTCOMES = {
  copied: { says: 'copied', good: true },
  already: { says: 'there already', good: true },
  different: { says: 'different', good: false },
  changed: { says: 'changed', good: false },
  failed: { says: 'failed', good: false },
  // The source holds it and can't give it: whoever closes the source then would lose it.
  passedOver: { says: 'passed over', good: false },
  // A copy owes the target nothing for a file that the source doesn't have.
  deleted: { says: 'deleted', good: true },
  onlyInTarget: { says: 'only in the target', good: true },
} as const satisfies Record<string, { says: string; good: boolean }>;

export type Outcome = keyof typeof OUTCOMES;
export const OUTCOME_NAMES = Object.keys(OUTCOMES) as Outcome[];

export interface CopyNumbers extends Record<Outcome, number> {
  /** From both stores, and it goes on while a long file passes: one that is copied counts twice, once there and once back. */
  bytesRead: number;
}

/** A file there is something to say of: every one that is neither copied nor there already. */
export interface Finding {
  outcome: Exclude<Outcome, 'copied' | 'already'>;
  /** Of what was passed over, the name the source has for it, which can hold any character. */
  key: string;
  /** A few words for people. No secret, address or folder. */
  why: string;
}

export interface CopyOptions {
  from: FileStore;
  to: FileStore;
  /** How many files at once, 1 to 64; 8 when absent. */
  atOnce?: number;
  /** Write over a file in the target, whoever put it there, if it isn't the same. `false` when absent: it is only told. */
  overwrite?: boolean;
  /** The path of the report file: what is proved is written there, and what an earlier run proved is not read again. */
  report?: string;
  /** Hears of every finding, however many there are (of what is passed over, the first 20 on each page of the source's list); the copy waits for it. */
  onFinding?(finding: Finding): void | Promise<void>;
  /** Called very often: at each piece of a file, and at each file that is done. */
  onProgress?(soFar: CopyNumbers): void;
}

export interface CopyAnswer {
  /** Every file of the source is in the target, with the same bytes and type, and its list passed nothing over. */
  ok: boolean;
  numbers: CopyNumbers;
  /** The first 1000 of each outcome. `onFinding` hears all of them. */
  findings: Record<Finding['outcome'], Finding[]>;
  /** Set when the copy ended early, because of which store and why. The numbers then tell of a part. */
  stopped: { store: Side; why: string } | null;
}

export type Side = 'from' | 'to';

const FINDINGS_KEPT = 1000;
/** So many writes refused in a row, and none taken: the target is full, or closed to us, though it still answers. */
const REFUSED_IN_A_ROW = 20;
const PROBE_WITHIN_MS = 15_000;
/**
 * S3 tells the time of a change by the second, so a second change right after the first can't be seen. A proof counts only
 * for a source file that had lain still this long; it also has to cover what the store's clock and ours differ by. The
 * target's file is always fresh when it is proved: there, a change within that second stays unseen until all is read again.
 */
const SETTLED_AFTER_MS = 5000;

/**
 * Copies every file, reads each back from the target, and compares it with what left the source. Deletes nothing.
 *
 * It throws for a wrong option, a report file it can't use, and a mistake in a callback. A store that fails is in the answer.
 */
export async function copyFiles(options: CopyOptions): Promise<CopyAnswer> {
  const { atOnce = 8 } = options;
  if (!Number.isInteger(atOnce) || atOnce < 1 || atOnce > 64) {
    throw new BadOptionError("A copy's 'atOnce' is a whole number from 1 to 64.");
  }
  const report = options.report === undefined ? null : await Report.open(options.report);
  try {
    return await new Copy(options, report).run(atOnce);
  } finally {
    await report?.close();
  }
}

/** An error, and the store it came from. */
class Trouble {
  readonly side: Side;
  readonly error: unknown;
  constructor(side: Side, error: unknown) {
    this.side = side;
    this.error = error;
  }
}

/** Thrown inside, to leave the work on a file when the whole copy ends. */
const ENDED = Symbol('the copy has ended');

interface Task {
  file: ListedFile;
  /** Whether the target's list had it. */
  there: boolean;
  number: number;
}

interface Settled {
  outcome: Exclude<Outcome, 'onlyInTarget' | 'passedOver'>;
  why: string;
  proof?: Proof;
}

class Copy {
  readonly #options: CopyOptions;
  readonly #report: Report | null;
  readonly #numbers = { ...(Object.fromEntries(OUTCOME_NAMES.map((name) => [name, 0])) as Record<Outcome, number>), bytesRead: 0 };
  readonly #findings: CopyAnswer['findings'] = { different: [], changed: [], failed: [], passedOver: [], deleted: [], onlyInTarget: [] };
  #stopped: CopyAnswer['stopped'] = null;
  #ended = false;
  /** What a callback threw. */
  #mistake: { error: unknown } | null = null;
  #refused = 0;
  /** The tasks under way, by their numbers, and what to call when one is done. */
  readonly #underWay = new Map<number, string>();
  #oneDone = () => {};

  constructor(options: CopyOptions, report: Report | null) {
    this.#options = options;
    this.#report = report;
  }

  async run(atOnce: number): Promise<CopyAnswer> {
    const tasks = this.#tasks();
    const worker = async () => {
      try {
        for (let step = await tasks.next(); !step.done; step = await tasks.next()) await this.#work(step.value);
      } catch (error) {
        this.#ended = true;
        this.#oneDone();
        if (error instanceof Trouble) this.#stop(error);
        else if (error !== ENDED) throw error;
      }
    };
    const workers = await Promise.allSettled(Array.from({ length: atOnce }, worker));
    await tasks.return();
    if (this.#mistake) throw this.#mistake.error;
    for (const result of workers) if (result.status === 'rejected') throw result.reason;
    const good = OUTCOME_NAMES.every((name) => OUTCOMES[name].good || this.#numbers[name] === 0);
    return { ok: good && !this.#stopped, numbers: { ...this.#numbers }, findings: this.#findings, stopped: this.#stopped };
  }

  /** Walks both lists and the report side by side, all in the order of the keys, a page of each in memory. */
  async *#tasks(): AsyncGenerator<Task, void, undefined> {
    const targets = new Ahead(this.#listed('to'));
    const proofs = new Ahead(this.#report?.earlier() ?? nothing());
    try {
      yield* this.#walk(targets, proofs);
    } finally {
      await proofs.close();
    }
  }

  async *#walk(targets: Ahead<ListedFile>, proofs: Ahead<Proof>): AsyncGenerator<Task, void, undefined> {
    let number = 0;
    let any = false;
    for await (const file of this.#listed('from')) {
      any = true;
      for (let other = await targets.first(); other && other.key < file.key; other = await targets.next()) {
        await this.#onlyInTarget(other.key);
      }
      const other = await targets.first();
      const target = other?.key === file.key ? other : null;
      if (target) targets.take();
      let proof = await proofs.first();
      while (proof && proof.key < file.key) proof = await proofs.next();
      if (this.#ended) return;
      if (target && proof?.key === file.key && stillHolds(proof, file, target)) {
        this.#count('already');
        continue;
      }
      while (!this.#ended && this.#mustWait(file.key, number)) {
        await new Promise<void>((done) => {
          this.#oneDone = done;
        });
      }
      if (this.#ended) return;
      this.#underWay.set(number, file.key);
      yield { file, there: target !== null, number };
      number++;
    }
    for (let other = await targets.first(); other && !this.#ended; other = await targets.next()) await this.#onlyInTarget(other.key);
    // A folder on a disk that was taken out looks like an empty one, and its files like deleted ones.
    if (any && !this.#ended && (await from('from', this.#options.from.list({ limit: 1 }))).files.length === 0) {
      throw new Trouble('from', new StoreUnavailableError('it had files, and has none now'));
    }
  }

  /**
   * For a file so far back that the report would get out of order. And `a` goes before `a/b`: once `a/b` is there, SeaweedFS
   * takes the folder `a` for a file and refuses a new `a`.
   */
  #mustWait(key: string, number: number): boolean {
    for (const [other, above] of this.#underWay) if (other <= number - REPORT_WINDOW || key.startsWith(`${above}/`)) return true;
    return false;
  }

  async *#listed(side: Side): AsyncGenerator<ListedFile, void, undefined> {
    let last = '';
    for (let after: string | null = ''; after !== null; ) {
      const page: Awaited<ReturnType<FileStore['list']>> = await from(side, this.#options[side].list({ after, limit: MAX_PAGE }));
      if (side === 'from') await this.#passedOver(page.passedOver);
      for (const file of page.files) {
        if (file.key <= last) throw new Trouble(side, new StoreUnavailableError('its list is not in the order of the keys'));
        last = file.key;
        yield file;
      }
      if (page.next !== null && page.next <= after) throw new Trouble(side, new StoreUnavailableError('its list goes round in a circle'));
      after = page.next;
    }
  }

  async #work({ file, there, number }: Task): Promise<void> {
    try {
      const settled = await this.#settle(file.key, there);
      if (!settled) return;
      const { outcome, why, proof } = settled;
      if (proof) await this.#report?.add(proof);
      if (outcome === 'copied' || outcome === 'already') this.#count(outcome);
      else await this.#found({ outcome, key: file.key, why });
    } finally {
      this.#underWay.delete(number);
      this.#oneDone();
    }
  }

  /** What became of one file; `null` when the copy ended before that was known. */
  async #settle(key: string, there: boolean): Promise<Settled | null> {
    const opened: { source?: FileFacts } = {};
    try {
      return await this.#bring(key, there, opened);
    } catch (error) {
      if (error === ENDED || this.#ended) return null;
      if (!(error instanceof Trouble)) throw error;
      return await this.#explain(key, error, opened.source);
    }
  }

  async #bring(key: string, there: boolean, opened: { source?: FileFacts }): Promise<Settled> {
    const { overwrite = false } = this.#options;
    for (let tries = 0, known = there; tries < 3; tries++) {
      if (known) {
        const { differs, proof } = await this.#compare(key, opened);
        if (differs === null) return this.#unlessChanged(key, opened.source, { outcome: 'already', why: '', proof });
        if (differs !== 'missing' && !overwrite) {
          return this.#unlessChanged(key, opened.source, { outcome: 'different', why: differs });
        }
      }
      try {
        return await this.#transfer(key, overwrite, opened);
      } catch (error) {
        // Somebody else put it there since the list was read. It is one like any other: compare it.
        if (!(error instanceof Trouble && error.side === 'to' && error.error instanceof FileExistsError)) throw error;
        known = true;
      }
    }
    return { outcome: 'failed', why: 'somebody else keeps writing and deleting it in the target' };
  }

  /** Reads both files whole, unless their facts differ already. */
  async #compare(key: string, opened: { source?: FileFacts }): Promise<{ differs: string | null; proof?: Proof }> {
    const at = new Date();
    const source = await this.#open('from', key);
    opened.source = source.facts;
    let target: Reading | undefined;
    try {
      target = await this.#open('to', key);
      if (source.facts.size !== target.facts.size) return { differs: 'another size' };
      if (source.facts.contentType !== target.facts.contentType) return { differs: 'another type' };
      const [sent, arrived] = await Promise.all([source.toEnd(), target.toEnd()]);
      return sent === arrived ? { differs: null, proof: proofOf(key, source, target, sent, at) } : { differs: 'other bytes' };
    } catch (error) {
      if (error instanceof Trouble && error.side === 'to' && error.error instanceof FileNotFoundError) return { differs: 'missing' };
      throw error;
    } finally {
      await Promise.all([source.close(), target?.close()]);
    }
  }

  /** Copies the file, then reads it back: what counts is what lies in the target. */
  async #transfer(key: string, overwrite: boolean, opened: { source?: FileFacts }): Promise<Settled> {
    const at = new Date();
    const source = await this.#open('from', key);
    opened.source = source.facts;
    const { contentType } = source.facts;
    try {
      await this.#options.to.put(key, source.pieces(), { contentType, overwrite });
      this.#refused = 0;
    } catch (error) {
      // An error of the source comes through as it was thrown.
      if (error instanceof Trouble || error === ENDED) throw error;
      const refused = error instanceof StoreUnavailableError;
      if (refused && ++this.#refused >= REFUSED_IN_A_ROW) this.#stop(new Trouble('to', error));
      throw new Trouble('to', error);
    } finally {
      await source.close();
    }
    const { sha256 } = source;
    if (sha256 === null) throw new Trouble('to', new StoreUnavailableError('it kept a file without reading all of it'));
    const target = await this.#open('to', key);
    try {
      const wrong =
        target.facts.size !== source.facts.size
          ? 'another size'
          : target.facts.contentType !== contentType
            ? 'another type'
            : (await target.toEnd()) !== sha256
              ? 'other bytes'
              : null;
      if (wrong !== null) return { outcome: 'failed', why: `the target now has ${wrong} than it was sent` };
      return await this.#unlessChanged(key, source.facts, { outcome: 'copied', why: '', proof: proofOf(key, source, target, sha256, at) });
    } finally {
      await target.close();
    }
  }

  /** What was found is good only for the file that was opened. */
  async #unlessChanged(key: string, source: FileFacts | undefined, settled: Settled): Promise<Settled> {
    const now = await from('from', this.#options.from.head(key));
    return changeIn(source, now) ?? settled;
  }

  /** Why the work on a file failed: it is gone or changed, it is this file, or it is the store. */
  async #explain(key: string, { side, error }: Trouble, source: FileFacts | undefined): Promise<Settled | null> {
    if (side === 'from') {
      if (error instanceof FileNotFoundError) return DELETED;
      const now = await this.#options.from.head(key).catch(() => undefined);
      const change = now === undefined ? null : changeIn(source, now);
      if (change) return change;
    }
    if (error instanceof StoreUnavailableError && !(await this.#answers(side))) {
      this.#stop(new Trouble(side, error));
      return null;
    }
    return { outcome: 'failed', why: `the ${side === 'from' ? 'source' : 'target'} says: ${saidBy(error)}` };
  }

  /** Whether a store still does the smallest thing. One that is down would fail every file, each after a long wait. */
  async #answers(side: Side): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((done) => {
      timer = setTimeout(() => done(false), PROBE_WITHIN_MS);
    });
    try {
      return await Promise.race([this.#options[side].list({ limit: 1 }).then(() => true, () => false), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #open(side: Side, key: string): Promise<Reading> {
    if (this.#ended) throw ENDED;
    const file = await from(side, this.#options[side].get(key));
    return new Reading(side, file, (bytes) => {
      if (this.#ended) throw ENDED;
      this.#numbers.bytesRead += bytes;
      this.#progress();
    });
  }

  #stop({ side, error }: Trouble): void {
    this.#stopped ??= { store: side, why: saidBy(error) };
    this.#ended = true;
    this.#oneDone();
  }

  #count(outcome: Outcome, many = 1): void {
    this.#numbers[outcome] += many;
    this.#progress();
  }

  #progress(): void {
    try {
      this.#options.onProgress?.({ ...this.#numbers });
    } catch (error) {
      // It may be called from inside a `put`, where it would look like a failure of the store.
      this.#mistake ??= { error };
      this.#ended = true;
      throw ENDED;
    }
  }

  async #found(finding: Finding): Promise<void> {
    this.#count(finding.outcome);
    await this.#tell(finding);
  }

  async #tell(finding: Finding): Promise<void> {
    const kept = this.#findings[finding.outcome];
    if (kept.length < FINDINGS_KEPT) kept.push(finding);
    await this.#options.onFinding?.(finding);
  }

  async #passedOver({ count, names }: PassedOver): Promise<void> {
    if (count === 0) return;
    this.#count('passedOver', count);
    for (const key of names) await this.#tell({ outcome: 'passedOver', key, why: 'the source holds it under a name that is no key, or it is damaged' });
  }

  #onlyInTarget(key: string): Promise<void> {
    return this.#found({ outcome: 'onlyInTarget', key, why: 'the source has no such file' });
  }
}

/** An open file, read once: counted and hashed as it passes. */
class Reading {
  readonly facts: FileFacts;
  /** Set once the last byte has passed. */
  sha256: string | null = null;
  readonly #side: Side;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #passed: (bytes: number) => void;

  constructor(side: Side, { body, range: _, ...facts }: OpenFile, passed: (bytes: number) => void) {
    this.facts = facts;
    this.#side = side;
    this.#reader = body.getReader();
    this.#passed = passed;
  }

  async *pieces(): AsyncGenerator<Uint8Array, void, undefined> {
    const hash = createHash('sha256');
    let size = 0;
    for (;;) {
      const { done, value } = await from(this.#side, this.#reader.read());
      if (done) break;
      size += value.length;
      this.#passed(value.length);
      hash.update(value);
      yield value;
    }
    if (size !== this.facts.size) {
      throw new Trouble(this.#side, new StoreUnavailableError('it gave another number of bytes than it said'));
    }
    this.sha256 = hash.digest('hex');
  }

  async toEnd(): Promise<string> {
    for await (const _ of this.pieces());
    return this.sha256 ?? '';
  }

  /** Lets go of it, wherever the reading stands. */
  async close(): Promise<void> {
    await this.#reader.cancel().catch(() => {});
  }
}

/** Gives the next of a sequence without taking it. */
class Ahead<T> {
  readonly #source: AsyncGenerator<T, void, undefined>;
  #held: T | null = null;

  constructor(source: AsyncGenerator<T, void, undefined>) {
    this.#source = source;
  }

  async first(): Promise<T | null> {
    this.#held ??= (await this.#source.next()).value ?? null;
    return this.#held;
  }

  take(): void {
    this.#held = null;
  }

  next(): Promise<T | null> {
    this.take();
    return this.first();
  }

  async close(): Promise<void> {
    await this.#source.return();
  }
}

async function* nothing(): AsyncGenerator<never, void, undefined> {}

async function from<T>(side: Side, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new Trouble(side, error);
  }
}

const proofOf = (key: string, source: Reading, target: Reading, sha256: string, at: Date): Proof => ({
  key,
  size: source.facts.size,
  sha256,
  at,
  source: source.facts.modifiedAt,
  target: target.facts.modifiedAt,
});

const DELETED: Settled = { outcome: 'deleted', why: 'from the source, during the copy' };

function changeIn(before: FileFacts | undefined, now: FileFacts | null): Settled | null {
  if (now === null) return DELETED;
  if (!before || (before.size === now.size && sameTime(before.modifiedAt, now.modifiedAt))) return null;
  return { outcome: 'changed', why: 'in the source, during the copy; the next run compares it anew' };
}

function stillHolds(proof: Proof, source: ListedFile, target: ListedFile): boolean {
  return (
    proof.size === source.size &&
    proof.size === target.size &&
    sameTime(proof.source, source.modifiedAt) &&
    sameTime(proof.target, target.modifiedAt) &&
    proof.at.getTime() - proof.source.getTime() >= SETTLED_AFTER_MS
  );
}

/** One store tells one file's time to the millisecond in a list and to the second elsewhere. */
function sameTime(a: Date, b: Date): boolean {
  const [one, other] = [a.getTime(), b.getTime()];
  const whole = one % 1000 === 0 || other % 1000 === 0;
  return one === other || (whole && Math.floor(one / 1000) === Math.floor(other / 1000));
}

/** Only our own errors promise a message without secrets. */
export function saidBy(error: unknown): string {
  if (error instanceof FileStoreError) return error.message;
  return `an unexpected error (${error instanceof Error ? error.name : typeof error})`;
}
