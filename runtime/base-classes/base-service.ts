/**
 * BaseService<TRepo, TEntity>
 *
 * The base of every generated service: the plain reads, forwarded to the
 * repository, and the bodies of the three writes.
 *
 * Its public reads each start with `requireRead`, which every service has to say (ACCESS-2c-2). A public method of your own
 * asks too: `this.requireRead()`, or `this.access.require('<permission>')`.
 *
 * It has no public write. A generated service declares `create`, `update` and
 * `delete` itself, over `createRow`, `updateRow` and `deleteRow`, and only when
 * its entity has them: `generate: { writes: false }` leaves them out (LAYER-3b).
 *
 * A write and every event about it are recorded in one transaction (LAYER-3,
 * ADR-049 §2): the lifecycle events, and the typed event the entity's `emits:`
 * declares. They commit together or not at all, so an event that cannot be
 * written fails the write. With nothing to record, a write opens no transaction.
 *
 * Generated services set `entityName`, `entityLabel` and `typedWriteEvents`, and
 * receive the event bus: Nest injects the `eventBus` property
 * (@Inject(EVENT_BUS) @Optional()), pattern-stack wiring passes it to the
 * constructor. With no bus there are no lifecycle events.
 *
 * Note: @Injectable() is applied on concrete services (not here) so that
 * NestJS DI metadata is emitted at the concrete class level. This matches
 * the pattern established by BaseRepository.
 */

import { Access } from '../access/access';
import { NotFoundError } from '../errors';
import { onceMore } from '../given-up';
import type { DomainEvent, DrizzleTransaction, IEventBus } from '../subsystems/events/event-bus.protocol';
import type { DrizzleTx } from '../types/drizzle';
import { entitySnapshot, diffSnapshots, diffWithCustomFields, buildLifecycleEvent, buildChangeEvents } from './lifecycle-events';
import { madeRowId, rememberMadeRow } from './made-rows';
import { assertGeneratedReadsOwned, assertInheritedReadsAsk, declareLibraryReads, GENERATED_READS, overrideBetween, refuseOlderGeneratedCode } from './read-surface';
import { aboutRowOf, aboutUntenantedRow, personSignedIn, tryGetRequester } from './tenant-context';

// ============================================================================
// IBaseRepository interface
// ============================================================================

/**
 * Structural interface that BaseRepository satisfies.
 * Use this as the TRepo constraint so BaseService is not coupled to the
 * concrete Drizzle-backed BaseRepository.
 */
export interface IBaseRepository<TEntity> {
  findById(id: string): Promise<TEntity | null>;
  findByIds(ids: string[]): Promise<TEntity[]>;
  list(options?: unknown): Promise<TEntity[]>;
  /**
   * `unknown` here is the structural CONSTRAINT only — a concrete repository's
   * `count(where?: RowFilter<typeof table>)` must satisfy it, and a narrower
   * function type fails under strict variance. Callers never see it:
   * `BaseService.count` / `list` take `Parameters<TRepo['count' | 'list']>[0]`,
   * the concrete repository's own types, so a stale `service.count(eq(…))` is a
   * compile error (READ-1 review #3).
   */
  count(where?: unknown): Promise<number>;
  exists(id: string): Promise<boolean>;
  create(input: Partial<TEntity>, tx?: unknown): Promise<TEntity>;
  /** The live row, updated; `null` when none in scope has the id. */
  update(id: string, input: Partial<TEntity>, tx?: unknown): Promise<TEntity | null>;
  /** The row it removed; `null` when no live one in scope has the id. */
  delete(id: string, tx?: unknown): Promise<TEntity | null>;
  /** The live row an update of `input` is about to change, read and locked on `tx`. */
  findForWrite(id: string, input: Partial<TEntity>, tx?: unknown): Promise<TEntity | null>;
  /** The tenant a row belongs to; `undefined` on an entity that has none. */
  tenantOf(row: TEntity): string | null | undefined;
  /** Whether the rows are the tenants themselves (TEN-2), so that a new one is in no requester's tenant. */
  readonly isTenantItself: boolean;
  /** Whether the row is soft-deleted: no read finds it, so an upsert that changes it publishes no declared event. */
  isDeleted(row: TEntity): boolean;
  /** Whether a key of a row is an encrypted column, which no event carries. */
  isEncrypted(key: string): boolean;
  /** Runs `fn` in a transaction the repository opens, with its handle. */
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
}

/**
 * What a write takes and returns, as the service's own repository types it: a joined-table child's repository takes the
 * flat input and returns the flat row, which is more than `TEntity`.
 */
export type CreateInput<TRepo extends IBaseRepository<any>> = Parameters<TRepo['create']>[0];
export type UpdateInput<TRepo extends IBaseRepository<any>> = Parameters<TRepo['update']>[1];
export type WrittenRow<TRepo extends IBaseRepository<any>> = Awaited<ReturnType<TRepo['create']>>;

/** The generated writes' word to {@link BaseService.writing}: what they run may run twice. */
const AGAIN = { again: true } as const;

/** What writes, or says that something was written, and asks for nothing: a method that calls one asks first. */
type Unasked = 'createRow' | 'updateRow' | 'deleteRow' | 'writing' | 'recordWrite' | 'emitUpserted' | 'repository';

/**
 * `true` while none of those is public on the service `S`. A generated service over an app's own base holds itself to it: an
 * override that leaves `protected` out makes the member public on every service of that base, for anybody to call. Only the
 * compiler can see it, so the sentence is the type's (ACCESS-2c-2).
 */
export type KeepsProtected<S> = [Extract<Unasked, keyof S>] extends [never]
  ? true
  : `keep '${Extract<Unasked, keyof S>}' protected on the service's base class: public, anybody writes through it and nothing asks`;

// ============================================================================
// Events
// ============================================================================

/** All a service needs of the event bus: its lifecycle events, published together on the write's transaction. */
export type ServiceEventBus = Pick<IEventBus, 'publishMany'>;

/** What a write is called once it has happened: the last word of its events' types. */
export type WriteEvent = 'created' | 'updated' | 'deleted';

/** What the typed bus is given beside the payload: the write's transaction, and who made it. */
export interface TypedEventOptions {
  tx?: DrizzleTransaction;
  metadata?: Record<string, unknown>;
}

/**
 * The typed event each write publishes (`emits:`), as the generated service prints them: one row per write, each the
 * publish call itself, so the compiler holds its payload to the declared event's. `actorId` is the requester's user id,
 * `null` when nobody is signed in.
 *
 * The rows are declared as methods: a family child's take its flat row, which is more than `TEntity`.
 */
export interface TypedWriteEvents<TEntity> {
  created?(entity: TEntity, options: TypedEventOptions, actorId: string | null): Promise<void>;
  updated?(entity: TEntity, options: TypedEventOptions, actorId: string | null): Promise<void>;
  deleted?(entity: TEntity, options: TypedEventOptions, actorId: string | null): Promise<void>;
}

// ============================================================================
// BaseService
// ============================================================================

/**
 * The writes a generated service declares itself, when its entity has them, and what an app's service base does instead
 * of having one: it would hide the generated write, or bring one back on an entity with none (LAYER-3b).
 */
const GENERATED_WRITES = {
  create: 'To wrap it, override `createRow` instead.',
  update: 'To wrap it, override `updateRow` instead.',
  delete: 'To wrap it, override `deleteRow` instead.',
  createWithOwner: 'To wrap it, override `createRow` instead.',
  requireCreateWithOwner: 'To narrow who may save it with its owner, override `createRow` and check there.',
  upsertByNaturalKey: "Give yours a name of its own, over `this.writing(…)` and the repository's `upsertByNaturalKey`.",
} as const;

export abstract class BaseService<TRepo extends IBaseRepository<TEntity>, TEntity> {
  /**
   * Entity name for event types (e.g., 'account' → 'account.created').
   * Set by generated services. If empty, lifecycle events are skipped.
   */
  protected entityName?: string;

  /** How an error names a row of this entity: `Contact`. Set by generated services; `entityName` without it. */
  protected entityLabel?: string;

  /**
   * A joined-table child's base entity name (RFC-0006 §5, A11): `communication` for
   * a `meeting` service. A child write emits `<entityName>.<event>` with the flat
   * snapshot AND `<baseEntityName>.<event>` with the base's slice of it, so a
   * subscriber to every kind of the base gets one stream. Unset on every other
   * service; a delete through the BASE service emits the base name only.
   */
  protected baseEntityName?: string;

  /**
   * The base table's column keys — what the base's slice of a child's flat
   * snapshot is cut by (see {@link baseEntityName}). Set with it.
   */
  protected baseSliceKeys?: ReadonlySet<string>;

  /**
   * The bus the lifecycle events go to. Absent when no events subsystem is
   * installed, and then a write records none.
   */
  protected eventBus?: ServiceEventBus | null;

  /** Whether a write records lifecycle events. `generate: { lifecycle_events: false }` in the entity YAML turns it off. */
  protected emitLifecycleEvents = true;

  /**
   * The fields of the row that have a system column's name and are the author's: `createdAt` declared without `timestamps`.
   * An event holds them like any other field. Set by a generated service that has one.
   */
  protected readonly declaredTimes?: ReadonlySet<string>;

  /**
   * Whether the entity has custom fields (`custom_fields:`, FIELDS-2): `fields` is then no column. An empty one asks for
   * nothing, and a change is recorded for each field in it. Set by generated services.
   */
  protected readonly hasCustomFields: boolean = false;

  /**
   * The typed event each write publishes. Empty unless the entity's `emits:` names one. A row of it only publishes, on the
   * transaction it is given: it runs again with a write that Postgres gave up (RETRY-1), so a mail in it would go out twice.
   */
  protected readonly typedWriteEvents: TypedWriteEvents<TEntity> = {};

  /** What whoever is asking may do. A generated service narrows it to the app's own permissions. */
  protected readonly access: Access<string> = new Access<string>();

  constructor(protected readonly repository: TRepo) {
    // `abstract` holds it for whoever compiles. This is for a service generated before services asked.
    if (typeof this.requireRead !== 'function') {
      refuseOlderGeneratedCode(this.constructor.name, 'A service written by hand: give it `requireRead()`, which asks for the permission its reads need.');
    }
  }

  /**
   * Asks for the permission every read of this entity needs. The first line of every public read, here and in a base of
   * your own.
   */
  protected abstract requireRead(): void;

  /**
   * Fail at CONSTRUCTION when a class between this base and the generated
   * service `owner` — a pattern's service base, a mixin — overrides `findById` /
   * `findByIds` / `list`, or has a method named like one of the service's API
   * reads. The generated service forwards those three straight to the repository
   * with their typed options, and defines the API reads itself, so such a method
   * would never run; this makes that loud instead of silent (READ-1 §3.4).
   * `count` is refused too: `page` counts through the repository, so an override
   * here would not decide its total. So is every write a generated service may
   * declare ({@link GENERATED_WRITES}), on every entity, whether or not this one
   * has it. And so is a second version of a read the service has from the
   * library, which asks for `readPermission` where that one may not, and a field
   * that hides any generated method (ACCESS-2c-2). Called by the generated constructor with its own
   * class and its API reads' names (`get`, `page`, and `search` where the entity
   * declares one; LAYER-2).
   */
  protected claimGeneratedReads(
    owner: abstract new (...args: never[]) => unknown,
    apiReads: readonly string[],
    readPermission: string,
  ): void {
    // Up to 0.37.1 a generated service passed its class alone.
    if (apiReads === undefined) refuseOlderGeneratedCode(owner.name);
    const counts = overrideBetween(this, owner, BaseService, ['count']);
    if (counts) {
      throw new Error(
        `${owner.name}: ${counts.at} would not decide a page's total, because the generated ${owner.name} ` +
          "counts through its repository (READ-1 §3.4). Override `count` on the pattern's repository base instead.",
      );
    }
    const writes = Object.keys(GENERATED_WRITES) as (keyof typeof GENERATED_WRITES)[];
    const write = overrideBetween(this, owner, BaseService, writes);
    if (write) {
      throw new Error(
        `${owner.name}: ${write.at} is a write, and a generated service declares its own, only when its entity has them ` +
          `(\`generate: { writes: false }\` takes them all off, \`insert_only\` the update and the delete). ${GENERATED_WRITES[write.method]}`,
      );
    }
    assertGeneratedReadsOwned(
      this,
      owner,
      BaseService,
      [...GENERATED_READS, ...apiReads],
      'To wrap a read, give the wrapper its own name or override it on a subclass of the generated service; ' +
        "to narrow which rows it returns, do it on the repository's `scopeAndOn`.",
    );
    assertInheritedReadsAsk(this, owner, readPermission);
  }

  /**
   * Fail at CONSTRUCTION when a class between this base and the generated service
   * `owner` has a method, or a field, named like an operation on a version
   * (`publish`, `freeze`, …). Called by the generated constructor of a version's
   * service (`version_of`, VERSION-1) and by no other: elsewhere those names are
   * free. It is called with `generate: { writes: false }` too, which takes the
   * operations off this service: one from here would bring it back (LAYER-3b).
   */
  protected claimVersionOperations(
    owner: abstract new (...args: never[]) => unknown,
    operations: readonly string[],
  ): void {
    const operation = overrideBetween(this, owner, BaseService, operations);
    if (!operation) return;
    throw new Error(
      `${owner.name}: ${operation.at} is named like an operation on a version, and the generated service of a version declares ` +
        "its own, unless `generate: { writes: false }` takes them off. Give yours a name of its own, over the repository's " +
        `\`${operation.method}\`.`,
    );
  }

  /**
   * Find a single entity by its primary key.
   * Returns null if not found.
   */
  async findById(id: string): Promise<TEntity | null> {
    this.requireRead();
    return this.repository.findById(id);
  }

  /**
   * Find multiple entities by their primary keys.
   */
  async findByIds(ids: string[]): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.findByIds(ids);
  }

  /**
   * List entities with optional filtering/pagination options.
   */
  async list(options?: unknown): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.list(options);
  }

  /**
   * Count entities matching an optional filter.
   */
  async count(where?: Parameters<TRepo['count']>[0]): Promise<number> {
    this.requireRead();
    return this.repository.count(where);
  }

  /**
   * Check whether an entity with the given id exists.
   */
  async exists(id: string): Promise<boolean> {
    this.requireRead();
    return this.repository.exists(id);
  }

  // ==========================================================================
  // The bodies of the writes
  //
  // For the generated `create` / `update` / `delete`, and for a method of your
  // own on a subclass, whether or not the entity has those three. They check no
  // permission: a method that calls one makes its own check first.
  // ==========================================================================

  /**
   * Insert a new entity, and record its `created` events — under the base's
   * name as well, with the base's slice, for a joined-table child.
   */
  protected createRow(input: CreateInput<TRepo>, tx?: unknown): Promise<WrittenRow<TRepo>> {
    return this.writing(
      tx,
      async (handle): Promise<WrittenRow<TRepo>> => {
        const row = await this.repository.create(input as Partial<TEntity>, handle);
        await this.recordWrite('created', row, undefined, handle);
        if (this.entityName) rememberMadeRow(handle, row, this.entityName);
        return row as WrittenRow<TRepo>;
      },
      'created',
      AGAIN,
    );
  }

  /**
   * Update a live row by id, and record its `updated` events, with a CHANGE
   * event for each field that changed. Throws {@link notFound} when no live row
   * in the caller's scope has the id. A joined-table child also records the
   * base's lifecycle event (base slice) and the CHANGE events of the base's own
   * fields under the base's name.
   *
   * An `input` that gives no field a value asks for nothing: the row comes back
   * as it is, with nothing written and nothing recorded (HTTP-1). Unless
   * `savedBeside` says that something of the row's is saved in another table with
   * it (its custom fields): then it is an update, with its events, and its
   * `updated_at` where the row has one.
   */
  protected updateRow(
    id: string,
    input: UpdateInput<TRepo>,
    tx?: unknown,
    { savedBeside = false }: { savedBeside?: boolean } = {},
  ): Promise<WrittenRow<TRepo>> {
    return this.writing(
      tx,
      async (handle): Promise<WrittenRow<TRepo>> => {
        const patch = input as Partial<TEntity>;
        const asksNothing = !savedBeside && this.asksNothing(patch);
        const before = asksNothing || this.recordsLifecycle() ? await this.repository.findForWrite(id, patch, handle) : undefined;
        if (before === null) throw this.notFound(id);
        if (asksNothing) return before as WrittenRow<TRepo>;
        const row = await this.repository.update(id, patch, handle);
        if (row === null) throw this.notFound(id);
        await this.recordWrite('updated', row, before, handle);
        return row as WrittenRow<TRepo>;
      },
      'updated',
      AGAIN,
    );
  }

  /**
   * Delete a live row by id, and record its `deleted` events — a joined-table
   * child's under the base's name too (its delete removes the base row). Throws
   * {@link notFound} when no live row in the caller's scope has the id.
   */
  protected deleteRow(id: string, tx?: unknown): Promise<void> {
    return this.writing(
      tx,
      async (handle) => {
        const row = await this.repository.delete(id, handle);
        if (row === null) throw this.notFound(id);
        await this.recordWrite('deleted', row, undefined, handle);
      },
      'deleted',
      AGAIN,
    );
  }

  /** Whether an update names nothing to change. */
  private asksNothing(patch: Partial<TEntity>): boolean {
    const empty = (value: unknown) => value !== null && typeof value === 'object' && Object.keys(value).length === 0;
    return Object.entries(patch).every(([key, value]) => value === undefined || (this.hasCustomFields && key === 'fields' && empty(value)));
  }

  /** The error for an id that no live row in the caller's scope has. The one text: `Contact <id> not found`. */
  protected notFound(id: string): NotFoundError {
    return new NotFoundError(`${this.entityLabel ?? this.entityName ?? 'Row'} ${id} not found`);
  }

  // ==========================================================================
  // A row saved with its owner (PART-4)
  // ==========================================================================

  /** Runs `fn` in a transaction, and hands it the handle the writes take. For a caller that saves more than one row. */
  inTransaction<T>(fn: (tx: DrizzleTx) => Promise<T>): Promise<T> {
    return this.repository.transaction((tx) => fn(tx as DrizzleTx));
  }

  /**
   * The id of `owner`, a row an `ownerEntity`'s create made on `tx`: what a part's `createWithOwner` takes, and nothing
   * else. A row read back, a copy, and a row of another transaction are refused.
   */
  protected ownerMadeHere(owner: object, ownerEntity: string, tx: DrizzleTx): string {
    const id = madeRowId(tx, owner, ownerEntity);
    if (id !== undefined) return id;
    throw new Error(
      `${this.constructor.name}.createWithOwner takes the row that ${ownerEntity}'s create returned on this same transaction, ` +
        'that object itself, and this is not it: it was read back, copied or made on another transaction, or an override ' +
        'of `createRow` returned another object than the one `super.createRow` gave it. To add to a ' +
        `${ownerEntity} that is already there, call \`create\`, which asks for its \`update\`.`,
    );
  }

  // ==========================================================================
  // The write's transaction and its events
  // ==========================================================================

  /**
   * Run a write: in the caller's transaction when it passed one; in one this opens when there is an event to record
   * beside it; else with none. `write` names the write a typed event could be declared for, and `fn` that may record one
   * of several (an upsert: `['created', 'updated']`) names them all. A `null` `tx` is none, as it is to the repositories
   * and the buses.
   *
   * `again` says `fn` holds repository writes and this service's events only, so the transaction opened here may run a
   * second time when Postgres gives it up (RETRY-1). The generated writes say it; leave it out for anything that sends or
   * calls something. It is not heeded on a service that overrides what `fn` calls to record ({@link recordsAsTheBaseDoes}).
   * With no transaction opened here `fn` runs once, and each repository write in it sees to itself.
   */
  protected writing<T, TTx = unknown>(
    tx: TTx | null | undefined,
    fn: (handle: TTx | undefined) => Promise<T>,
    write?: WriteEvent | readonly WriteEvent[],
    { again = false }: { again?: boolean } = {},
  ): Promise<T> {
    if (tx) return onceMore(tx, () => fn(tx));
    const declared = (write === undefined ? [] : [write].flat()).some((one) => this.typedWriteEvents[one] !== undefined);
    const records = this.recordsLifecycle() || declared;
    if (!records) return fn(undefined);
    const run = () => this.repository.transaction((handle) => fn(handle as TTx));
    return again && this.recordsAsTheBaseDoes() ? onceMore(undefined, run) : run();
  }

  /**
   * Whether what a generated write runs inside its transaction is still the library's. An override of one of these is
   * code of the app's for a service, which never runs twice: that service's writes are answered 409 without a retry.
   */
  private recordsAsTheBaseDoes(): boolean {
    const base = BaseService.prototype as unknown as Record<string, unknown>;
    const mine = this as unknown as Record<string, unknown>;
    return ['writing', 'recordWrite', 'emitUpserted'].every((name) => mine[name] === base[name]);
  }

  /**
   * Record everything a write publishes, on its transaction: the lifecycle events, then the typed one. `before` is the
   * row an update changed. An error here fails the write. `baseWrite` is what happened to a joined-table child's base
   * row, where that isn't what happened to the child (an upsert).
   */
  protected recordWrite(
    write: WriteEvent,
    row: TEntity,
    before: TEntity | undefined,
    tx: unknown,
    baseWrite: WriteEvent = write,
    /** `false`: the lifecycle events only, not the one `emits:` declares. */
    declared = true,
  ): Promise<void> {
    const requester = tryGetRequester();
    return this.inTenantOf(row, async () => {
      await this.recordLifecycle(write, baseWrite, row, before, tx);
      if (!declared) return;
      await this.typedWriteEvents[write]?.(
        row,
        {
          tx: tx as DrizzleTransaction | undefined,
          metadata: requester ? { userId: requester.userId } : undefined,
        },
        // A person's id or nothing: the app's own actor has an id, and a payload that reads it would name no one real.
        personSignedIn(requester) ?? null,
      );
    });
  }

  /**
   * Record what an `upsertByNaturalKey` publishes, from the repository's result: what a create publishes when it inserted
   * the row and what an update does when it changed it (the lifecycle event, then the one `emits:` declares), and nothing
   * when it left the row alone. For a joined-table child the lifecycle event goes under both names (RFC-0006 §4.2): the
   * child's follows the child row's `created`, the base's the base row's (`baseCreated`), so repairing an orphan base row
   * is a created child under an updated base. No per-field CHANGE events: an upsert reads no row before it writes.
   *
   * An upsert also changes a soft-deleted row, which stays deleted. That records the lifecycle event and not the declared
   * one: a job it starts would find no row, and an `update()` of such a row finds none either.
   */
  protected emitUpserted(
    result: { row: TEntity; created: boolean; changed: boolean; baseCreated?: boolean },
    tx: unknown,
  ): Promise<void> {
    const { row, created, changed, baseCreated = created } = result;
    if (!changed) return Promise.resolve();
    return this.recordWrite(created ? 'created' : 'updated', row, undefined, tx, baseCreated ? 'created' : 'updated', !this.repository.isDeleted(row));
  }

  /**
   * Publish in the tenant the row is in. A bus takes an event's tenant from the requester, and everywhere but inside
   * `withAllTenants()` that is the row's own. There a create names its row's owner itself, which may be any tenant, so its
   * events (the whole row, and the jobs they start) would land in the caller's. Nor is a row of the tenant's own table in
   * the caller's: a new household is a tenant of its own, whichever one its creator is in, or none (TEN-2).
   *
   * A row of an entity with no tenant belongs to none, so with nobody naming one its events are the null partition's
   * (`aboutUntenantedRow`). A row that has a tenant, written by a requester who names none, publishes as they are: the
   * bus refuses it.
   */
  private inTenantOf(row: TEntity, publish: () => Promise<void>): Promise<void> {
    const requester = tryGetRequester();
    const rowsOwn = requester?.tenantScope === 'all' || this.repository.isTenantItself;
    if (!rowsOwn && requester?.tenantId !== undefined) return publish();
    const tenantId = this.repository.tenantOf(row);
    if (tenantId === undefined) return aboutUntenantedRow(publish);
    return rowsOwn ? aboutRowOf(tenantId, publish) : publish();
  }

  /** The id an event about `row` carries: the row's own. A junction, whose key is its pair, overrides it. */
  protected eventEntityId(row: TEntity): string {
    return (row as { id: string }).id;
  }

  /** Whether a write records lifecycle events: a bus is installed, and the entity has them on. */
  private recordsLifecycle(): boolean {
    return Boolean(this.emitLifecycleEvents && this.entityName && this.eventBus);
  }

  /** The lifecycle and CHANGE events of one write, in one publish: the entity's own, then the base's copy of a child's. */
  private async recordLifecycle(
    write: WriteEvent,
    baseWrite: WriteEvent,
    row: TEntity,
    before: TEntity | undefined,
    tx: unknown,
  ): Promise<void> {
    if (!this.recordsLifecycle()) return;
    const id = this.eventEntityId(row);
    const snapshot = (of: TEntity) =>
      entitySnapshot(of as Record<string, unknown>, (key) => this.repository.isEncrypted(key), this.declaredTimes);
    const after = write === 'deleted' ? undefined : snapshot(row);
    const events: DomainEvent[] = [buildLifecycleEvent(this.entityName!, write, id, after)];
    if (this.baseEntityName) {
      events.push(buildLifecycleEvent(this.baseEntityName, baseWrite, id, after && this.baseSliceKeys ? this.baseSlice(after) : undefined));
    }
    if (before !== undefined && after !== undefined) {
      const old = snapshot(before);
      const changes = this.hasCustomFields ? diffWithCustomFields(old, after, this.declaredTimes) : diffSnapshots(old, after, this.declaredTimes);
      events.push(...buildChangeEvents(this.entityName!, id, changes));
      if (this.baseEntityName) {
        const baseChanges = changes.filter((c) => this.baseSliceKeys?.has(c.field));
        events.push(...buildChangeEvents(this.baseEntityName, id, baseChanges));
      }
    }
    await this.eventBus!.publishMany(events, tx as DrizzleTransaction | undefined);
  }

  /** A child's flat snapshot, cut to the base's columns. */
  private baseSlice(snapshot: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(snapshot).filter(([key]) => this.baseSliceKeys!.has(key)));
  }
}

declareLibraryReads(BaseService, ['findById', 'findByIds', 'list', 'count', 'exists']);
