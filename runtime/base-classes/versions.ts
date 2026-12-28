/**
 * Versions of an entity (`version_of`, VERSION-1): the one rule for what a frozen version refuses, and the operations
 * that move a version through its states.
 *
 * **Frozen means nobody edits it.** Every write a repository makes goes through `BaseRepository.changing`, which asks
 * {@link assertChangeable} here. The rule sits on the repository's writes and never on a foreign key: a cascade from a
 * row outside the version still takes the part that refers to it, and the version stays, one part shorter.
 *
 * **Lock order: the owner, then the version, then what is under it.** Every operation keeps it. A write to a part takes
 * the version (`FOR SHARE`) and then the part, and so does the locked read a service makes before an update
 * (`findForWrite`): a part locked first would wait for the version while a delete of the draft holds that and waits for the
 * part. An update of the version's own row takes the version too. So `lockDraft` comes FIRST in any transaction that
 * writes the version or anything under it and then touches the version, its owner, or runs an operation. Without it, that
 * transaction holds the version and waits for the owner while an operation holds the owner and waits for the version, and
 * Postgres ends one of them (40P01). A refused edit holds the version as well: after one, start a new transaction.
 *
 * A version is locked `FOR NO KEY UPDATE`, or `FOR UPDATE` where a column of a unique changes, as its `number` does or
 * what an update names (`ChangeScope.lock`): that write needs the strongest lock anyway, and taking it at once means no lock
 * is ever raised.
 * The operations are written for READ COMMITTED (each statement sees what committed while it waited). REPEATABLE READ
 * is safe, but answers 40001 where they would have waited.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, getColumns, getTableName, isNotNull, isNull, max, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';

import { constraintViolationOf, MissingReferenceError } from '../db-constraint-errors';
import { BadRequestError, ConflictError, NotFoundError } from '../errors';
import type { DrizzleClient, DrizzleTx } from '../types/drizzle';
import { inTransactionAgain } from './inheritance';
import { column } from './table-columns';
import { versionState, versionStateConditions, type VersionState, type VersionStateRow } from './version-states';

export { VERSION_STATES, versionState, type VersionState, type VersionStateRow } from './version-states';

// ============================================================================
// The tree
// ============================================================================

/** One entity under a version: a part, a part of a part, or a family child of one. */
export interface VersionPart {
  /** The entity's name, as the YAML writes it. */
  readonly entity: string;
  readonly table: PgTable;
  /** This table's column that points at the row above it: a part's key, or a family child's `id`. */
  readonly key: string;
  /** The table of the row above it. */
  readonly of: PgTable;
  /** This table's other keys into the tree, and the table each points at (the version's own among them). */
  readonly refs: ReadonlyArray<{ readonly key: string; readonly of: PgTable }>;
  /** The table has `created_at` / `updated_at`. */
  readonly timestamps: boolean;
}

/**
 * A version entity and everything under it, printed once per version entity in the relations manifest
 * (`<TABLE>_TREE`). `parts` is in insert order: each after the row above it and after every other part it refers to.
 * The guard walks up it, from a row to its version; the copy walks down it.
 */
export interface VersionTree {
  readonly entity: string;
  readonly table: PgTable;
  readonly timestamps: boolean;
  readonly owner: { readonly entity: string; readonly table: PgTable; readonly key: string };
  readonly parts: readonly VersionPart[];
}

/** The predicate "this version is in that state", over whichever table handle a query holds. */
export function versionIs(table: PgTable, state: VersionState): SQL {
  const conditions = versionStateConditions(state).map(({ column: name, is }) => {
    const col = column(table, name, 'versionIs');
    return is === 'null' ? isNull(col) : isNotNull(col);
  });
  return and(...conditions) as SQL;
}

const idOf = (table: PgTable): PgColumn => column(table, 'id', 'version tree');

/** The way from a table up to its version, nearest first. Empty for the version's own table. */
function pathToVersion(tree: VersionTree, table: PgTable): VersionPart[] {
  const path: VersionPart[] = [];
  let at = table;
  while (at !== tree.table) {
    const part = tree.parts.find((p) => p.table === at);
    if (part === undefined || path.includes(part)) {
      throw new Error(`version tree of '${tree.entity}': a repository names this tree, but its table is not in it.`);
    }
    path.push(part);
    at = part.of;
  }
  return path;
}

// ============================================================================
// Refusals
// ============================================================================

/** The columns only the operations write. `label` is a person's, and is never one of them. */
const OPERATION_COLUMNS = ['number', 'frozenAt', 'liveFrom', 'liveUntil'] as const;

/** A version row, as far as this module reads it. */
interface VersionRow extends VersionStateRow {
  readonly id: string;
  readonly number: number | null;
  readonly label: string | null;
  readonly liveUntil: Date | null;
}

/** A version read up the tree, with its owner's id: whose it is. */
interface VersionOfOwner extends VersionRow {
  readonly owner: string;
}

const words = (name: string): string => name.replace(/_/g, ' ');

/** `Version 3 (Spring)`; a draft has no number: `This draft (Spring)`. */
function nameOf(row: VersionRow): string {
  const base = row.number === null ? 'This draft' : `Version ${row.number}`;
  return row.label ? `${base} (${row.label})` : base;
}

function refuse(code: string, tree: VersionTree, row: VersionRow, message: string): ConflictError {
  return new ConflictError(message, {
    code,
    details: { entity: tree.entity, version: row.number, state: versionState(row) },
  });
}

const NEW_DRAFT = 'Make a new draft from it and change that.';

function frozen(tree: VersionTree, row: VersionRow, entity: string): ConflictError {
  const what =
    entity === tree.entity ? 'only its label can change' : `no ${words(entity)} in it can be added, changed or deleted`;
  return refuse('version_frozen', tree, row, `${nameOf(row)} is frozen: ${what}. ${NEW_DRAFT}`);
}

function refuseOperationColumns(tree: VersionTree, input: Readonly<Record<string, unknown>>): void {
  const named = OPERATION_COLUMNS.filter((name) => input[name] !== undefined);
  if (named.length === 0) return;
  throw new BadRequestError(
    `${words(tree.entity)}: ${named.join(', ')} can't be written: freezing, publishing, withdrawing and retiring a version set ${named.length > 1 ? 'them' : 'it'}.`,
    { code: 'version_column' },
  );
}

/** What an entity whose rows are only ever added answers to anything else (`insert_only`). */
export function insertOnlyRefusal(entity: string, attempted: string): ConflictError {
  return new ConflictError(`A row of ${words(entity)} is only ever added: it can't be ${attempted}. Add another one instead.`, {
    code: 'insert_only',
    details: { entity },
  });
}

// ============================================================================
// The guard
// ============================================================================

/**
 * Refuse an upsert whose key could find a row of another version. The guard asks about the version the new values name,
 * and Postgres then updates whichever row the key finds: the two are one version only when the key names what the row is
 * under. That is a part's owner (`version_natural_key` says the same of a `natural_key`, when generating), a family
 * child's own `id`, and for a version itself its owner and its `number`. The owner alone proves whose version it is and not
 * that it is a draft: `(id, owner)` finds a frozen one, and nothing asks about it, because its row is written as a new one.
 * `number` does: no input can name it (`refuseOperationColumns`), so the values have it empty, and only a draft's is.
 */
export function assertUpsertKeepsVersion(tree: VersionTree, table: PgTable, key: readonly string[], repository: string): void {
  const [part] = pathToVersion(tree, table);
  const named = part === undefined ? [tree.owner.key, 'number'] : [part.key];
  if (named.every((name) => key.includes(name))) return;
  throw new Error(
    `${repository}: an upsert on (${key.join(', ')}) is refused under a version, because it could change a row of another ` +
      `version, frozen or not. Upsert on a unique that names ${named.map((name) => `'${name}'`).join(' and ')}, or update the rows by id.`,
  );
}

/**
 * The changes the guard has to ask about: new rows that name the same row above them, and the same references, are one
 * question. A batch into one draft is then one locking read, not one for each row.
 */
export function askedOnce(tree: VersionTree, table: PgTable, changes: readonly RowChange[]): readonly RowChange[] {
  if (changes.length < 2) return changes;
  const [part] = pathToVersion(tree, table);
  const keys = part === undefined ? [tree.owner.key] : [part.key, ...part.refs.map(({ key }) => key)];
  const asked = new Map<string, RowChange>();
  changes.forEach((change, i) => {
    const question = change.kind === 'create' ? JSON.stringify(keys.map((key) => change.input[key] ?? null)) : String(i);
    if (!asked.has(question)) asked.set(question, change);
  });
  return [...asked.values()];
}

/** A row a repository is about to add; an upsert is one too. */
export interface NewRow {
  readonly kind: 'create';
  readonly input: Readonly<Record<string, unknown>>;
  /** Where the caller put it in a batch that is written in another order. */
  readonly at?: number;
}

/** A change a repository is about to make to one row, by its id. */
export type ChangeById =
  | { readonly kind: 'update'; readonly id: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly kind: 'delete'; readonly id: string }
  | { readonly kind: 'restore'; readonly id: string };

/** What a repository is about to write. */
export type RowChange = NewRow | ChangeById;

/** The repository's own predicates: which of its rows this caller may write, and its tenant on any table of the tree. */
export interface ChangeScope {
  /** Narrows a by-id read of the repository's own table to the row the write will match, so any other stays "not there". */
  readonly row: (where: SQL) => SQL | undefined;
  /** How strongly the write locks its own row. */
  readonly lock: 'update' | 'no key update';
  /** The tenant's predicate on another table of the tree; `undefined` when there is none. */
  readonly tenant: (table: PgTable) => SQL | undefined;
}

/**
 * Whether a change needs anything read. The one that doesn't: an update that sets a version's `label` and nothing else
 * is allowed in every state. A new version is a draft, but its owner is read (`assertOwnerSeen`). Both refuse an input
 * that names a column the operations own.
 */
export function changeNeedsVersion(tree: VersionTree, table: PgTable, change: RowChange): boolean {
  if (table !== tree.table) return true;
  if (change.kind === 'delete' || change.kind === 'restore') return true;
  refuseOperationColumns(tree, change.input);
  if (change.kind === 'create') return true;
  const named = Object.keys(change.input).filter((key) => change.input[key] !== undefined);
  return !(named.length === 1 && named[0] === 'label');
}

/**
 * Refuse a write to a frozen version, or to a row under one, and hold the version still until the write commits.
 * Must run in the transaction that then writes.
 *
 * - The version's own row is locked as strongly as the write will need it, never `FOR SHARE`: two updates that both
 *   held a share would each wait for the other to raise it (40P01).
 * - A row under a version locks the version `FOR SHARE`: a freeze waits for the write, and a write that waited for a
 *   freeze reads the version as frozen. Two writers of one draft don't wait for each other.
 * - No row ever changes version, so the version a row was read under is the one it is written under.
 * - A row refers only to rows of its own version. Those keys cascade, so a reference into another version would let an
 *   edit of that one's draft delete a row here, frozen or not.
 *
 * **A refusal says nothing about a row the caller may not see.** One that names a version is given only to a caller who
 * can read it: whether they may read the owner a write names is asked before this (`assertFollowedReadable`, and here the
 * tenant), and an id that names a row they can't see answers exactly as an id that names none.
 *
 * **`false` when the row to change by its id isn't one the write would match**: it isn't there, isn't in scope, or was
 * deleted. Nothing is locked then, so the write must not be sent. It is a statement of its own and would see what others
 * committed since: the row back, and its version frozen. A new row is always `true`: with nothing to ask about it (it names
 * no version), the database answers.
 */
export async function assertChangeable(
  tx: DrizzleTx,
  tree: VersionTree,
  table: PgTable,
  change: RowChange,
  scope: ChangeScope,
): Promise<boolean> {
  const path = pathToVersion(tree, table);
  const [part] = path;

  if (part === undefined) {
    if (change.kind === 'create') {
      await assertOwnerSeen(tx, tree, change.input[tree.owner.key], scope);
      return true;
    }
    const rows = await tx
      .select()
      .from(tree.table)
      .where(scope.row(eq(idOf(tree.table), change.id)))
      .for(scope.lock);
    const row = rows[0] as unknown as VersionRow | undefined;
    if (row === undefined) return false;
    if (versionState(row) !== 'draft') throw frozen(tree, row, tree.entity);
    if (change.kind !== 'update') return true;
    const owner = change.input[tree.owner.key];
    if (owner === undefined) return true;
    // The database's own comparison (`A0EE…` is `a0ee…`), against this row's owner. Any other id is a move, and whether it
    // names a row is not said.
    const same = await tx
      .select({ id: idOf(tree.table) })
      .from(tree.table)
      .where(and(eq(idOf(tree.table), change.id), eq(column(tree.table, tree.owner.key, 'version tree'), owner)));
    if (same.length === 0) {
      throw refuse('version_moved', tree, row, `${nameOf(row)} belongs to its ${words(tree.owner.entity)} and can't move to another.`);
    }
    return true;
  }

  if (change.kind === 'create') {
    const aboveId = change.input[part.key];
    // No owner in the input: the key is NOT NULL, and the insert says so.
    if (aboveId === undefined || aboveId === null) return true;
    const version = await versionAbove(tx, tree, part.of, and(eq(idOf(part.of), aboveId), scope.tenant(tree.table)), true);
    if (version === undefined) throw noRowAbove(part, aboveId);
    if (versionState(version) !== 'draft') throw frozen(tree, version, part.entity);
    await refuseOtherVersions(tx, tree, part, version, change.input);
    return true;
  }

  const version = await versionAbove(tx, tree, table, scope.row(eq(idOf(table), change.id)), true);
  if (version === undefined) return false;
  if (versionState(version) !== 'draft') throw frozen(tree, version, part.entity);
  if (change.kind !== 'update') return true;
  await refuseOtherVersions(tx, tree, part, version, change.input);
  const aboveId = change.input[part.key];
  // A family child's `key` is its own id, which an update never moves.
  if (aboveId === undefined || aboveId === null || part.key === 'id') return true;
  const next = await versionAbove(tx, tree, part.of, and(eq(idOf(part.of), aboveId), scope.tenant(tree.table)), false);
  if (next === undefined) throw noRowAbove(part, aboveId);
  if (next.id !== version.id) {
    throw refuse('version_moved', tree, version, `This ${words(part.entity)} belongs to its version and can't move to another one. Add it there instead.`);
  }
  return true;
}

/**
 * A part's key to a row that isn't there, or is another tenant's. Not left to the key: a unique that names it and not the
 * tenant (`tenant: false`) is checked first, and would say that the row is there and what it holds.
 */
function noRowAbove(part: VersionPart, id: unknown): MissingReferenceError {
  return new MissingReferenceError(column(part.table, part.key, 'version tree').name, String(id), getTableName(part.of));
}

/**
 * A new version under an owner of another tenant is refused as one under no owner at all. The key would refuse it too,
 * but the unique on "one draft" is checked first and names no tenant, so it would say that the owner is there.
 */
async function assertOwnerSeen(tx: DrizzleTx, tree: VersionTree, owner: unknown, scope: ChangeScope): Promise<void> {
  const { table, key } = tree.owner;
  const mine = scope.tenant(table);
  if (mine === undefined || owner === undefined || owner === null) return;
  const rows = await tx.select({ id: idOf(table) }).from(table).where(and(eq(idOf(table), owner), mine));
  if (rows.length === 0) throw new MissingReferenceError(column(tree.table, key, 'version tree').name, String(owner), getTableName(table));
}

/**
 * Refuse a reference to a row of another version. The row it names is read without a lock (no row changes version) and
 * without the caller's scope, because the key holds the tenant (KEY-1) and nothing else of it. So what the refusal says depends on
 * whose the row is: one of the same owner, which the caller can see, is named as such; any other answers exactly as an
 * id that names no row.
 */
async function refuseOtherVersions(
  tx: DrizzleTx,
  tree: VersionTree,
  part: VersionPart,
  version: VersionOfOwner,
  input: Readonly<Record<string, unknown>>,
): Promise<void> {
  for (const { key, of } of part.refs) {
    const id = input[key];
    if (id === undefined || id === null) continue;
    const target = await versionAbove(tx, tree, of, eq(idOf(of), id), false);
    if (target?.id === version.id) continue;
    if (target === undefined || target.owner !== version.owner) {
      throw new MissingReferenceError(column(part.table, key, 'version tree').name, String(id), getTableName(of));
    }
    const what = words(tree.parts.find((p) => p.table === of)?.entity ?? tree.entity);
    throw refuse(
      'version_reference',
      tree,
      version,
      `This ${words(part.entity)} can't refer to a ${what} of another version (${key}). Name one of its own version.`,
    );
  }
}

/** The version a row of `from` is under, joined up the tree in one statement; `undefined` when `where` matches none. */
async function versionAbove(
  tx: DrizzleTx,
  tree: VersionTree,
  from: PgTable,
  where: SQL | undefined,
  lock: boolean,
): Promise<VersionOfOwner | undefined> {
  const v = tree.table;
  const pick = (name: string) => column(v, name, 'version tree');
  let query = tx
    .select({
      id: pick('id'),
      number: pick('number'),
      label: pick('label'),
      frozenAt: pick('frozenAt'),
      liveFrom: pick('liveFrom'),
      liveUntil: pick('liveUntil'),
      owner: pick(tree.owner.key),
    })
    .from(from)
    .$dynamic();
  for (const part of pathToVersion(tree, from)) {
    query = query.innerJoin(part.of, eq(idOf(part.of), column(part.table, part.key, 'version tree'))) as unknown as typeof query;
  }
  const rows = await (lock ? query.where(where).for('share', { of: v }) : query.where(where));
  return rows[0] as unknown as VersionOfOwner | undefined;
}

// ============================================================================
// The operations
// ============================================================================

/** A swap: the version that is now in force, and the one it replaced (`null` when there was none). */
export interface VersionSwap<TVersion> {
  readonly version: TVersion;
  readonly closed: TVersion | null;
}

type Operation = 'draftFrom' | 'freeze' | 'goLive' | 'publish' | 'withdraw' | 'retire' | 'lockDraft';

/** Per operation: the states it starts from, what it can't do in another, and what to do there instead. */
const OPERATIONS: Readonly<
  Record<Operation, { from: readonly VersionState[]; cant: string; instead: Readonly<Partial<Record<VersionState, string>>> }>
> = {
  draftFrom: { from: ['waiting', 'live', 'past'], cant: "can't be copied into a new draft", instead: { draft: 'Change it as it is.' } },
  freeze: { from: ['draft'], cant: "can't be frozen again", instead: {} },
  goLive: {
    from: ['waiting'],
    cant: "can't go live",
    instead: { draft: 'Freeze it first, or publish it.', past: 'Make a new draft from it and publish that.' },
  },
  publish: { from: ['draft', 'waiting'], cant: "can't be published", instead: { past: 'Make a new draft from it and publish that.' } },
  withdraw: { from: ['waiting'], cant: "can't be withdrawn", instead: { live: 'Retire it, or publish another.' } },
  retire: { from: ['live'], cant: "can't be retired", instead: { draft: 'It was never in force: delete it instead.', waiting: 'Withdraw it instead.' } },
  lockDraft: { from: ['draft'], cant: "can't be edited", instead: { waiting: 'Withdraw it first.', live: NEW_DRAFT, past: NEW_DRAFT } },
};

const IS_IN: Readonly<Record<VersionState, (row: VersionRow) => string>> = {
  draft: () => 'it is a draft',
  waiting: () => 'it is waiting to go live',
  live: () => 'it is live',
  past: (row) => `it was in force until ${row.liveUntil!.toISOString()}`,
};

/**
 * The operations on one version entity's rows. A generated repository offers each under its own name; its service
 * forwards them, unless the entity says `generate: { writes: false }`.
 *
 * Each takes the caller's transaction or opens one, locks the owner and then the version, checks the state it starts
 * from, and returns the row it changed. A caller whose own work belongs to the change (ending what hangs on a live
 * version) passes its `tx`: if that work throws, the version is as it was.
 */
export class VersionOperations<TVersion> {
  constructor(
    private readonly db: DrizzleClient,
    private readonly tree: VersionTree,
    /** The repository's read scope over the version's table. */
    private readonly scoped: (where: SQL) => SQL | undefined,
  ) {}

  /** Freeze a draft: number it, and refuse every change to it and under it from here on. */
  freeze(id: string, tx?: DrizzleTx): Promise<TVersion> {
    return this.locked('freeze', id, 'update', tx, async (t, row) => (await this.toWaiting(t, row)) as unknown as TVersion);
  }

  /** Put a waiting version in force and end the one that was, at one instant. */
  goLive(id: string, tx?: DrizzleTx): Promise<VersionSwap<TVersion>> {
    return this.locked('goLive', id, 'no key update', tx, (t, row) => this.toLive(t, row));
  }

  /** Freeze a draft and put it in force, or put a waiting version in force. */
  publish(id: string, tx?: DrizzleTx): Promise<VersionSwap<TVersion>> {
    return this.locked('publish', id, 'update', tx, async (t, row) =>
      this.toLive(t, versionState(row) === 'draft' ? await this.toWaiting(t, row) : row),
    );
  }

  /** Turn a waiting version, which was never in force, back into a draft. It gives its number back. */
  withdraw(id: string, tx?: DrizzleTx): Promise<TVersion> {
    return this.locked('withdraw', id, 'update', tx, async (t, row) => {
      await this.refuseSecondDraft(t, this.ownerOf(row));
      return (await this.write(t, id, { frozenAt: null, number: null })) as unknown as TVersion;
    });
  }

  /** End the live version with nothing after it. */
  retire(id: string, tx?: DrizzleTx): Promise<TVersion> {
    return this.locked('retire', id, 'no key update', tx, async (t, row) => {
      const at = await this.moment(t, this.ownerOf(row));
      return (await this.write(t, id, { liveUntil: at })) as unknown as TVersion;
    });
  }

  /** A new draft of the same owner, with a copy of everything under a frozen version. `label` is not copied. */
  draftFrom(id: string, tx?: DrizzleTx): Promise<TVersion> {
    // The source is frozen, so nothing can change it: only the owner is locked.
    return this.locked('draftFrom', id, null, tx, async (t, row) => {
      await this.refuseSecondDraft(t, this.ownerOf(row));
      const copy = await copyVersion(t, this.tree, id).catch((err: unknown) => {
        // Every key was good when it was read, so one that isn't now names a row deleted since.
        if (constraintViolationOf(err)?.code !== 'foreign_key_violation') throw err;
        throw new ConflictError(`A row that ${nameOf(row)} refers to was deleted while it was being copied. Try again.`, {
          code: 'version_copy_interrupted',
          details: { entity: this.tree.entity, version: row.number, state: versionState(row) },
          cause: err,
        });
      });
      return (await this.read(t, eq(this.col('id'), copy))) as unknown as TVersion;
    });
  }

  /**
   * Hold a draft still for a whole save. FIRST in any transaction that writes the version or anything under it and then
   * touches the version, its owner, or runs an operation: it takes the locks in the order the operations do. One save at
   * a time holds it, so two can't leave both their parts in one draft.
   */
  lockDraft(id: string, tx: DrizzleTx): Promise<TVersion> {
    return this.locked('lockDraft', id, 'update', tx, async (_t, row) => row as unknown as TVersion);
  }

  // ── The two moves `publish` makes, each on a row that is locked and in the right state ────────────────────────────

  private async toWaiting(tx: DrizzleTx, row: VersionRow): Promise<VersionRow> {
    const owner = this.ownerOf(row);
    const waiting = await this.inState(tx, owner, 'waiting');
    if (waiting) {
      throw refuse('owner_has_waiting', this.tree, waiting, `${nameOf(waiting)} is waiting to go live. Put it live or withdraw it first.`);
    }
    const number = this.col('number');
    return this.write(tx, row.id, {
      frozenAt: await this.moment(tx, owner),
      number: sql`(select coalesce(max(${number}), 0) + 1 from ${this.tree.table} where ${this.ofOwner(owner)})`,
    });
  }

  private async toLive(tx: DrizzleTx, row: VersionRow): Promise<VersionSwap<TVersion>> {
    const owner = this.ownerOf(row);
    const at = await this.moment(tx, owner);
    const live = await this.inState(tx, owner, 'live');
    // Two statements, the old version first: Postgres checks "one live version" row by row.
    const closed = live ? await this.write(tx, live.id, { liveUntil: at }) : null;
    const version = await this.write(tx, row.id, { liveFrom: at });
    return { version: version as unknown as TVersion, closed: closed as unknown as TVersion | null };
  }

  // ── Shared ────────────────────────────────────────────────────────────────

  private col(name: string): PgColumn {
    return column(this.tree.table, name, `${this.tree.entity} version`);
  }

  private ownerOf(row: VersionRow): string {
    return (row as unknown as Record<string, unknown>)[this.tree.owner.key] as string;
  }

  private ofOwner(owner: string): SQL {
    return eq(this.col(this.tree.owner.key), owner);
  }

  private async read(tx: DrizzleTx, where: SQL): Promise<VersionRow | undefined> {
    const rows = await tx.select().from(this.tree.table).where(where);
    return rows[0] as unknown as VersionRow | undefined;
  }

  private inState(tx: DrizzleTx, owner: string, state: VersionState): Promise<VersionRow | undefined> {
    return this.read(tx, and(this.ofOwner(owner), versionIs(this.tree.table, state)) as SQL);
  }

  private async refuseSecondDraft(tx: DrizzleTx, owner: string): Promise<void> {
    const draft = await this.inState(tx, owner, 'draft');
    if (!draft) return;
    const name = draft.label ? ` (${draft.label})` : '';
    throw refuse('owner_has_draft', this.tree, draft, `There is already a draft${name}. Change it, or delete it first.`);
  }

  /** Lock the owner and then the version, check the state the operation starts from, and run it. */
  private locked<T>(
    operation: Operation,
    id: string,
    lock: 'update' | 'no key update' | null,
    tx: DrizzleTx | undefined,
    fn: (tx: DrizzleTx, row: VersionRow) => Promise<T>,
  ): Promise<T> {
    const { tree } = this;
    return inTransactionAgain(this.db, tx, async (t) => {
      const mine = this.scoped(eq(this.col('id'), id));
      const missing = () => new NotFoundError(`${words(tree.entity)} ${id} not found`);
      // A version never changes owner, so the owner read here is still its owner once the lock is held.
      const [found] = await t.select({ owner: this.col(tree.owner.key) }).from(tree.table).where(mine);
      if (found === undefined) throw missing();
      await t.select({ id: idOf(tree.owner.table) }).from(tree.owner.table).where(eq(idOf(tree.owner.table), found.owner)).for('no key update');
      const query = t.select().from(tree.table).where(mine).$dynamic();
      const rows = await (lock === null ? query : query.for(lock));
      const row = rows[0] as unknown as VersionRow | undefined;
      // Deleted while this waited for the lock.
      if (row === undefined) throw missing();
      const state = versionState(row);
      const { from, cant, instead } = OPERATIONS[operation];
      if (!from.includes(state)) {
        const advice = instead[state];
        throw refuse(`version_is_${state}`, tree, row, `${nameOf(row)} ${cant}: ${IS_IN[state](row)}.${advice ? ` ${advice}` : ''}`);
      }
      return fn(t, row);
    });
  }

  private async write(tx: DrizzleTx, id: string, set: Record<string, unknown>): Promise<VersionRow> {
    const rows = await tx
      .update(this.tree.table)
      .set({ ...set, ...(this.tree.timestamps ? { updatedAt: new Date() } : {}) })
      .where(eq(this.col('id'), id))
      .returning();
    return rows[0] as unknown as VersionRow;
  }

  /**
   * The instant of a change: the later of the database's clock and the owner's latest one, so a clock that steps back
   * never ends a version before it began. Read after the owner's lock, with `clock_timestamp()`: `now()` is when the
   * transaction began, and one that began earlier may swap later. Cut to milliseconds, as a JavaScript date is, so the
   * value read back is the value stored.
   */
  private async moment(tx: DrizzleTx, owner: string): Promise<Date> {
    const [row] = await tx
      .select({
        clock: sql<number>`floor(extract(epoch from clock_timestamp()) * 1000)::float8`.mapWith(Number),
        from: max(this.col('liveFrom')),
        until: max(this.col('liveUntil')),
      })
      .from(this.tree.table)
      .where(this.ofOwner(owner));
    const latest = [row?.from, row?.until].map((at) => (at instanceof Date ? at.getTime() : 0));
    return new Date(Math.max(row!.clock, ...latest));
  }
}

// ============================================================================
// The copy
// ============================================================================

/**
 * Copy a version and everything under it, and return the new version's id. Reads the ids of every row in the tree,
 * gives each a new one, then writes each table with ONE `INSERT … SELECT`, in which any uuid column whose value is a
 * copied row's id becomes that row's new id. So:
 *
 * - it needs no list of which columns point inside the version; a reference to a row outside keeps its value;
 * - no row travels to this process, and the size of the version is no limit on a statement (the ids go as two arrays);
 * - a uuid column that holds a row's own id on purpose is rewritten with it, and an id kept inside JSON is not.
 *
 * A soft-deleted part is copied as it is, so nothing that refers to it is left dangling.
 */
async function copyVersion(tx: DrizzleTx, tree: VersionTree, from: string): Promise<string> {
  const to = randomUUID();
  const renamed = new Map<string, string>([[from, to]]);
  const copied = new Map<PgTable, string[]>([[tree.table, [from]]]);
  const uuids = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;

  for (const part of tree.parts) {
    const above = copied.get(part.of);
    if (above === undefined) throw new Error(`version tree of '${tree.entity}': '${part.entity}' comes before the row above it.`);
    const key = column(part.table, part.key, 'version tree');
    const rows = await tx.select({ id: idOf(part.table) }).from(part.table).where(sql`${key} = any(${uuids(above)})`);
    const ids = rows.map((row) => row.id as string);
    copied.set(part.table, ids);
    // A family child has its base row's id, which has its new one already.
    for (const id of ids) if (!renamed.has(id)) renamed.set(id, randomUUID());
  }

  const now = new Date();
  const map = sql`select * from unnest(${uuids([...renamed.keys()])}, ${uuids([...renamed.values()])}) as m(old, new)`;
  const copyTable = async (table: PgTable, timestamps: boolean, leave: ReadonlySet<string>) => {
    const joins: SQL[] = [];
    const names: SQL[] = [];
    const values: SQL[] = [];
    for (const [prop, col] of Object.entries(getColumns(table)) as Array<[string, PgColumn]>) {
      if (leave.has(prop)) continue;
      names.push(sql`${sql.identifier(col.name)}`);
      if (timestamps && (prop === 'createdAt' || prop === 'updatedAt')) {
        values.push(sql`${sql.param(now, col)}`);
      } else if (col.getSQLType() === 'uuid') {
        const m = sql.identifier(`renamed_${joins.length}`);
        joins.push(sql` left join renamed ${m} on ${m}.old = ${col}`);
        values.push(sql`coalesce(${m}.new, ${col})`);
      } else {
        values.push(sql`${col}`);
      }
    }
    const rows = sql`select ${sql.join(values, sql`, `)} from ${table}${sql.join(joins, sql``)} where ${idOf(table)} = any(${uuids(copied.get(table)!)})`;
    await tx.execute(sql`with renamed as materialized (${map}) insert into ${table} (${sql.join(names, sql`, `)}) ${rows}`);
  };

  await copyTable(tree.table, tree.timestamps, new Set<string>([...OPERATION_COLUMNS, 'label']));
  for (const part of tree.parts) await copyTable(part.table, part.timestamps, new Set());
  return to;
}
