/**
 * The ladder engine's operations (ADR-050 §5, §6; LADDER-1): writing a definition, publishing it, and placing subjects.
 *
 * **Locks.** An evaluation shares its ladders and then locks its subjects; everything else holds its one ladder alone and
 * waits for no subject. Two of those cannot deadlock. Three can: an evaluation that holds a subject waits behind a swap
 * that is queued for the ladder, while another evaluation that got the ladder before it wants that subject. Postgres ends
 * one of them (40P01), and an operation in a transaction of its own is then tried again.
 *
 * **In a caller's transaction** a ladder stays held until the caller commits, and a 40P01 is the caller's to try again.
 * `evaluate` and `forget` come after the caller's writes to the subjects, as the last thing it does. `save`, `withdraw`,
 * `retire` and `delete` don't share a transaction with writes to subjects at all, in either order.
 */
import { requireRequester, MissingTenantIdError } from '../../base-classes/tenant-context';
import { BadRequestError, ConflictError, NotFoundError } from '../../errors';
import type { DrizzleClient, DrizzleTx } from '../../types/drizzle';
import { constraintViolationOf } from '../../db-constraint-errors';
import { leavesIn, problemsOf, readsTier } from './check';
import type { ConditionKinds, VersionInForce } from './condition-kinds';
import { conditionInput, readDefinition, type Definition, type DefinitionInput, type LadderProblem } from './definition';
import { moveBetween, type MembershipEvent } from './gates';
import { LADDER_MODES } from './modes';
import type { LadderModeName, Move } from './names';
import { placeSubjects, type Ladder, type MembershipMove, type OnLadder } from './place';
import type { SubjectRegistry } from './registry';
import { LadderStore, type LadderRow, type LadderTables, type Tenant, type VersionRow, type VersionTree } from './store';

/** What the engine needs of the generated `ladder_version` repository: VERSION-1's operations. */
export interface LadderVersions {
  lockDraft(versionId: string, tx: DrizzleTx): Promise<unknown>;
  draftFrom(versionId: string, tx: DrizzleTx): Promise<{ readonly id: string }>;
  freeze(versionId: string, tx: DrizzleTx): Promise<unknown>;
  goLive(versionId: string, tx: DrizzleTx): Promise<{ readonly version: { readonly liveFrom: Date | null } }>;
  withdraw(versionId: string, tx: DrizzleTx): Promise<unknown>;
  retire(versionId: string, tx: DrizzleTx): Promise<{ readonly liveUntil: Date | null }>;
}

export interface LaddersDeps {
  readonly db: DrizzleClient;
  readonly tables: LadderTables;
  /** The app's own file of kinds: one row per leaf kind. */
  readonly kinds: ConditionKinds;
  readonly registry: SubjectRegistry;
  readonly versions: LadderVersions;
  /** The project's tenant column (`tenant_id`, `workspace_id`); `null` in a project with no tenants. */
  readonly tenantColumn: string | null;
  /** Subjects in one transaction of a publish or a rebuild. */
  readonly pageSize?: number;
}

/** A move that was made, and whose. */
export interface SubjectMove extends MembershipMove {
  readonly ladderId: string;
  readonly subjectId: string;
}

/** What a version would move, or moved: how many subjects from which tier to which (`null`: on no tier). */
export interface VersionMoves {
  readonly versionId: string;
  readonly moves: readonly { readonly from: string | null; readonly to: string | null; readonly subjects: number }[];
}

/** A definition that can't be kept as it was written. */
export class LadderDefinitionError extends BadRequestError {
  constructor(readonly problems: readonly LadderProblem[]) {
    super(inOneText(problems), { code: 'ladder_definition' });
  }
}
/** A draft that can't go live as it is. It is still a draft. */
export class LadderNotReadyError extends ConflictError {
  constructor(readonly problems: readonly LadderProblem[]) {
    super(inOneText(problems), { code: 'ladder_not_ready' });
  }
}
/** The version is live, and ladders that read this one were not evaluated again: they are behind until they are rebuilt. */
export class LaddersBehindError extends Error {
  override readonly name = 'LaddersBehindError';
  constructor(
    readonly versionId: string,
    readonly ladderIds: readonly string[],
    cause: unknown,
  ) {
    super(`version ${versionId} is live, and the ladders that read it are behind: rebuild ${ladderIds.join(', ')}`, { cause });
  }
}

const inOneText = (problems: readonly LadderProblem[]) => problems.map(({ path, message }) => (path ? `${path}: ${message}` : message)).join('\n');

export type Ladders = ReturnType<typeof createLadders>;

export function createLadders({ db, tables, kinds, registry, versions, tenantColumn, pageSize = 500 }: LaddersDeps) {
  // ── Transactions, and the ladders one holds ────────────────────────────────

  const tenant = (): Tenant => {
    if (tenantColumn === null) return null;
    const { tenantId, tenantScope } = requireRequester();
    if (!tenantId || tenantScope === 'all') throw new MissingTenantIdError('ladders');
    return { column: tenantColumn, id: tenantId };
  };
  const storeOf = (tx: DrizzleTx) => new LadderStore(tx, tables, tenant());

  /** In the caller's transaction; or in one of its own, tried again when Postgres ends it to break a deadlock. */
  const within = async <T>(tx: DrizzleTx | undefined, work: (store: LadderStore, tx: DrizzleTx) => Promise<T>): Promise<T> => {
    if (tx) {
      const store = storeOf(tx);
      await store.refuseOldSnapshots();
      return work(store, tx);
    }
    for (let left = 3; ; left--) {
      try {
        return await db.transaction((own) => work(storeOf(own as unknown as DrizzleTx), own as unknown as DrizzleTx), { isolationLevel: 'read committed' });
      } catch (error) {
        if (left === 1 || !isDeadlock(error)) throw error;
      }
    }
  };

  const ladderOf = async (store: LadderStore, ladderId: string): Promise<LadderRow> => {
    const [ladder] = await store.ladders([ladderId], null);
    if (!ladder) throw new NotFoundError(`ladder ${ladderId} not found`);
    return ladder;
  };
  const versionIn = async (store: LadderStore, ladderId: string, state: VersionRow['state']) =>
    (await store.versions({ ladderIds: [ladderId] })).find((version) => version.state === state);

  /** Shares those ladders and every ladder they read, and reads the versions in force of each. One deleted meanwhile is left out. */
  const hold = async (store: LadderStore, held: Map<string, Held>, ladderIds: readonly string[]): Promise<void> => {
    for (let next = ladderIds; ; ) {
      const missing = [...new Set(next)].filter((ladderId) => !held.has(ladderId)).sort();
      if (missing.length === 0) return;
      const ladders = await store.ladders(missing, 'SHARE');
      const all = await store.versions({ ladderIds: missing });
      const trees = await store.trees(all.filter(isInForce).map((version) => version.versionId), kinds);
      for (const ladder of ladders) held.set(ladder.id, { ...ladder, versions: all.filter((version) => version.ladderId === ladder.id), trees });
      next = [...(await store.laddersOfTiers(readBy([...trees.values()]))).values()];
    }
  };
  const readBy = (trees: readonly VersionTree[]): string[] =>
    trees.flatMap((tiers) => leavesIn({ tiers }).flatMap((leaf) => readsTier(leaf, kinds) ?? []));

  // ── Placing subjects ───────────────────────────────────────────────────────

  /**
   * One page: every subject on every ladder that is its own, and under each version that waits. With `onlyNext`, only
   * the latter, for that ladder: looking at what a version would do moves nobody.
   */
  const evaluatePage = async (
    store: LadderStore,
    tx: DrizzleTx,
    subjectType: string,
    ids: readonly string[],
    onlyNext?: Started,
  ): Promise<SubjectMove[]> => {
    const held = new Map<string, Held>();
    const whereTheyAre = async (subjectIds: readonly string[]) => {
      const on = await registry.laddersOf(subjectType, subjectIds, tx);
      await hold(store, held, [...[...on.values()].flat().map(({ ladderId }) => ladderId), ...(await store.laddersWithRowsOf(subjectType, subjectIds))]);
      return on;
    };
    if (onlyNext) {
      // Held first, whoever is on it by now: everyone of this page may have left it since they were listed.
      await hold(store, held, [onlyNext.ladderId]);
      assertStillWaiting(held.get(onlyNext.ladderId)?.versions ?? [], onlyNext);
    }
    await whereTheyAre(ids);
    const existing = await registry.lockExisting(subjectType, ids, tx);
    const gone = ids.filter((subjectId) => !existing.has(subjectId));
    if (gone.length > 0) await store.forget(subjectType, gone);
    const subjectIds = ids.filter((subjectId) => existing.has(subjectId));
    if (subjectIds.length === 0) return [];
    // Asked again now that they are locked: a reference, or a row of theirs, may have changed while this waited.
    const on = await whereTheyAre(subjectIds);

    const at = await store.clock();
    const inForce = [...held.values()].flatMap((ladder) => asLadder(ladder, 'live') ?? []);
    const remembering = [...held.values()].filter(({ mode }) => LADDER_MODES[mode].remembers).map(({ id }) => id);
    const events = await store.events(subjectIds, [...held.keys()], remembering);
    const fieldsOf = new Map<string, Readonly<Record<string, unknown>>>();
    const asked = new Set<string>();
    const context = {
      at,
      subjectType,
      fieldTypes: registry.fieldTypes(subjectType),
      tx,
      fields: async (names: readonly string[]) => {
        const more = names.filter((name) => !asked.has(name));
        for (const name of more) asked.add(name);
        if (more.length > 0) for (const [subjectId, fields] of await registry.fields(subjectType, subjectIds, more, tx)) fieldsOf.set(subjectId, { ...fieldsOf.get(subjectId), ...fields });
        return fieldsOf;
      },
    };

    const placed = onlyNext ? [] : await placeSubjects({ subjectIds, ladders: inForce, on, events, kinds, context });
    const moves = placed.flatMap(({ ladderId, subjectId, move }) => (move ? [{ ladderId, subjectId, ...move }] : []));
    await store.record(placed, at);
    for (const { ladderId, subjectId, causes: _causes, ...event } of moves) {
      const ofLadder = events.get(ladderId) ?? new Map<string, MembershipEvent[]>();
      events.set(ladderId, ofLadder.set(subjectId, [...(ofLadder.get(subjectId) ?? []), event]));
    }

    for (const ladder of held.values()) {
      const waiting = asLadder(ladder, 'waiting');
      if (!waiting || (onlyNext && onlyNext.ladderId !== ladder.id)) continue;
      const theirs = subjectIds.filter((subjectId) => isOn(on, subjectId, ladder.id));
      const others = inForce.filter(({ id }) => id !== ladder.id);
      const next = await placeSubjects({ subjectIds: theirs, ladders: [waiting, ...others], on, events, kinds, context });
      await store.writeNext(ladder.id, waiting.versionId, next.filter((placement) => placement.ladderId === ladder.id));
      const left = subjectIds.filter((subjectId) => !theirs.includes(subjectId));
      if (left.length > 0) await store.deleteNext(ladder.id, left);
    }
    return moves;
  };

  /** A misspelt type would find none of its subjects, and take them all for deleted. */
  const known = (subjectType: string): void => {
    if (registry.subjectTypes.includes(subjectType)) return;
    throw new BadRequestError(`'${subjectType}' is no kind of subject here: there is ${registry.subjectTypes.map((type) => `'${type}'`).join(', ')}`, {
      code: 'ladder_subject_type',
    });
  };

  const evaluate = async (subjectType: string, subjectIds: readonly string[], tx?: DrizzleTx): Promise<SubjectMove[]> => {
    known(subjectType);
    const ids = [...new Set(subjectIds.map((subjectId) => subjectId.toLowerCase()))].sort();
    const moves: SubjectMove[] = [];
    for (let start = 0; start < ids.length; start += pageSize) {
      const some = ids.slice(start, start + pageSize);
      moves.push(...(await within(tx, (store, own) => evaluatePage(store, own, subjectType, some))));
    }
    return moves;
  };

  /**
   * Everyone who is on one of those ladders or stands on one, once each. A ladder that isn't there doesn't stop the
   * others, and its id is given back: deleted meanwhile, or never a ladder of this tenant.
   */
  const rebuild = async (ladderIds: readonly string[]): Promise<{ notFound: readonly string[] }> => {
    const seen = new Set<string>();
    const notFound: string[] = [];
    for (const ladderId of ladderIds) {
      const [ladder] = await within(undefined, (store) => store.ladders([ladderId], null));
      if (!ladder) {
        notFound.push(ladderId);
        continue;
      }
      const lists = [
        (after: string | null) => within(undefined, (_store, tx) => registry.subjectsOn(ladderId, after, pageSize, tx)),
        (after: string | null) => within(undefined, (store) => store.subjectsStandingOn(ladderId, after, pageSize)),
      ];
      for (const list of lists) {
        for await (const ids of pagesOf(list, pageSize)) {
          const some = ids.filter((id) => !seen.has(id));
          for (const id of some) seen.add(id);
          if (some.length > 0) await evaluate(ladder.subjectType, some);
        }
      }
    }
    return { notFound };
  };

  // ── A definition, and publishing it ────────────────────────────────────────

  const definitionOf = async (store: LadderStore, versionId: string): Promise<Definition> => {
    const [version] = await store.versions({ versionIds: [versionId] });
    if (!version) throw new NotFoundError(`ladder version ${versionId} not found`);
    const tiers = (await store.trees([versionId], kinds)).get(versionId) as VersionTree;
    return {
      versionId,
      description: version.description,
      tiers: tiers.map(({ id, name, conditions }) => ({
        id,
        name,
        ...(conditions ? { conditions: conditionInput(conditions, kinds) } : {}),
      })),
    };
  };

  /** Which version a `prepare` or a `publish` is about, frozen if it was a draft. */
  const start = (ladderId: string, versionId: string | undefined): Promise<Started> =>
    within(undefined, async (store, tx) => {
      await store.lockFreezes();
      const ladder = await ladderOf(store, ladderId);
      const all = await store.versions({ ladderIds: [ladderId] });
      const [waiting, draft] = [all.find(({ state }) => state === 'waiting'), all.find(({ state }) => state === 'draft')];
      if (versionId === undefined && waiting && draft) {
        throw new ConflictError(
          `version ${waiting.number} (${waiting.versionId}) is waiting to go live, and there is a newer draft (${draft.versionId}): name the version you mean, or withdraw the one that is waiting`,
          { code: 'ladder_two_versions' },
        );
      }
      const chosen = versionId === undefined ? (waiting ?? draft) : all.find((version) => version.versionId === versionId);
      if (!chosen && versionId !== undefined) throw new NotFoundError(`ladder ${ladderId} has no version ${versionId}`);
      if (!chosen) {
        throw new ConflictError('there is nothing to publish: make a draft first. If a publish stopped after its version went live, rebuild the ladders that read this one', {
          code: 'ladder_nothing_to_publish',
        });
      }
      if (chosen.state === 'draft') {
        await versions.freeze(chosen.versionId, tx);
        const problems = await judge(store, tx, ladder, all, chosen.versionId);
        if (problems.length > 0) throw new LadderNotReadyError(problems);
      }
      const now = await store.versions({ ladderIds: [ladderId] });
      const frozen = now.find((version) => version.versionId === chosen.versionId);
      if (frozen) refuseOnceLive(frozen);
      if (frozen?.state !== 'waiting') throw changedMeanwhile(); // withdrawn, or deleted, since it was read
      return {
        ladderId,
        subjectType: ladder.subjectType,
        versionId: frozen.versionId,
        frozenAt: frozen.frozenAt as string,
        liveVersionId: liveIn(now),
      };
    });

  /** Everything wrong with a version that has just been frozen, among the tenant's other ladders in force. */
  const judge = async (store: LadderStore, tx: DrizzleTx, ladder: LadderRow, own: readonly VersionRow[], versionId: string): Promise<readonly LadderProblem[]> => {
    const readings = await store.conditionsThatRead(kinds);
    const tree = (await store.trees([versionId], kinds)).get(versionId) as VersionTree;
    const ladderOfTier = await store.laddersOfTiers([...readings.map(({ tierId }) => tierId), ...readBy([tree])]);
    // Every ladder that reads another, for the loops, and every ladder this one reads.
    const around = [...readings.map(({ ladderId }) => ladderId), ...readBy([tree]).flatMap((tierId) => ladderOfTier.get(tierId) ?? [])].filter((id) => id !== ladder.id);
    const rows = new Map((await store.ladders([...new Set(around)], null)).map((row) => [row.id, row]));
    const inForce = (await store.versions({ ladderIds: [...rows.keys()] })).filter(isInForce);
    const live = own.find(({ state }) => state === 'live');
    const trees = await store.trees([...inForce.map((version) => version.versionId), ...(live ? [live.versionId] : [])], kinds);
    const asInForce = (row: LadderRow, id: string): VersionInForce => ({ ladderId: row.id, subjectType: row.subjectType, versionId: id, tiers: trees.get(id) as VersionTree });
    return problemsOf({
      version: { ladderId: ladder.id, subjectType: ladder.subjectType, mode: ladder.mode, versionId, tiers: tree },
      live: live ? asInForce(ladder, live.versionId) : null,
      inForce: inForce.map((version) => asInForce(rows.get(version.ladderId) as LadderRow, version.versionId)),
      subjectType: ladder.subjectType,
      fieldTypes: registry.fieldTypes(ladder.subjectType),
      ladderOfTier,
      kinds,
      tx,
    });
  };

  /** Works out where the version puts everyone who was not worked out yet. */
  const workOut = async (started: Started): Promise<void> => {
    const { ladderId, subjectType, versionId } = started;
    const list = (after: string | null) => within(undefined, (_store, tx) => registry.subjectsOn(ladderId, after, pageSize, tx));
    for await (const ids of pagesOf(list, pageSize)) {
      await within(undefined, async (store, tx) => {
        const left = await store.withoutNext(versionId, ids);
        if (left.length > 0) await evaluatePage(store, tx, subjectType, left, started);
      });
    }
  };

  /** Puts the version live and rewrites who stands where; `false` when someone who stands there was not worked out. */
  const swap = (started: Started): Promise<VersionMoves['moves'] | false> =>
    within(undefined, async (store, tx) => {
      const { ladderId, versionId } = started;
      // Alone from here on, so what is checked now still holds when the version goes live.
      await store.ladders([ladderId], 'NO KEY UPDATE');
      const all = await store.versions({ ladderIds: [ladderId] });
      assertStillWaiting(all, started);
      const left = await store.standingWithoutNext(ladderId, versionId, 1);
      if (left.length > 0) throw new NotWorkedOut();
      const { version } = await versions.goLive(versionId, tx);
      const wentLive = all.filter(({ state }) => state !== 'draft');
      const moves = await store.nextMoves(ladderId, versionId);
      await store.swap(
        ladderId,
        versionId,
        moves.map(({ from, to }) => ({ from, to, move: moveBetween(from, to, wentLive) as Move })),
        version.liveFrom as Date,
      );
      return moves;
    }).catch((error: unknown) => {
      if (error instanceof NotWorkedOut) return false as const;
      throw error;
    });

  /** The ladders that read this one, directly or through others. */
  const readersOf = async (store: LadderStore, ladderId: string): Promise<string[]> => {
    const readings = await store.conditionsThatRead(kinds);
    const ladderOfTier = await store.laddersOfTiers(readings.map(({ tierId }) => tierId));
    const readers = new Set<string>();
    for (let read = [ladderId]; read.length > 0; ) {
      const more = readings.filter(({ ladderId: reader, tierId }) => read.includes(ladderOfTier.get(tierId) ?? '') && !readers.has(reader)).map((reading) => reading.ladderId);
      for (const reader of more) readers.add(reader);
      read = [...new Set(more)];
    }
    return [...readers];
  };

  return {
    /** A ladder with no version yet. Neither its mode nor its kind of subject ever changes. */
    create: async ({ mode, subjectType }: { mode: LadderModeName; subjectType: string }, tx?: DrizzleTx): Promise<{ ladderId: string }> => {
      known(subjectType);
      return within(tx, async (store) => ({ ladderId: await store.createLadder(mode, subjectType) }));
    },

    /** A new draft: a copy of the live version, or of the last one when none is live, or an empty first one. */
    draft: (ladderId: string, tx?: DrizzleTx): Promise<Definition> =>
      within(tx, async (store, own) => {
        await ladderOf(store, ladderId);
        const all = await store.versions({ ladderIds: [ladderId] });
        const frozen = all.filter(({ state }) => state !== 'draft');
        const source = frozen.find(({ state }) => state === 'live') ?? frozen.at(-1);
        if (source) return definitionOf(store, (await versions.draftFrom(source.versionId, own)).id);
        if (all.length > 0) throw new ConflictError('there is already a draft: change it', { code: 'ladder_has_draft' });
        return definitionOf(store, await store.createDraft(ladderId));
      }),

    /** Replaces everything the draft says. The last save wins. */
    save: (ladderId: string, definition: DefinitionInput, tx?: DrizzleTx): Promise<Definition> =>
      within(tx, async (store, own) => {
        const { subjectType } = await ladderOf(store, ladderId);
        const draft = await versionIn(store, ladderId, 'draft');
        if (!draft) throw new ConflictError('there is no draft to save: make one first', { code: 'ladder_no_draft' });
        await versions.lockDraft(draft.versionId, own);
        const read = readDefinition(definition, {
          tierIds: await store.tiersOf(ladderId),
          kinds,
          subject: { subjectType, fieldTypes: registry.fieldTypes(subjectType) },
        });
        if ('problems' in read) throw new LadderDefinitionError(read.problems);
        await store.replaceDefinition(ladderId, draft.versionId, read.tiers, read.description, kinds);
        return definitionOf(store, draft.versionId);
      }),

    /** What a version says, in the form `save` takes. */
    definition: (versionId: string): Promise<Definition> => within(undefined, (store) => definitionOf(store, versionId)),

    /** Freezes the draft, if no version waits yet, and works out what it would move. Again, it carries on. */
    prepare: async (ladderId: string, versionId?: string): Promise<VersionMoves> => {
      const started = await start(ladderId, versionId);
      await workOut(started);
      const moves = await within(undefined, (store) => store.nextMoves(ladderId, started.versionId));
      return { versionId: started.versionId, moves };
    },

    /** Prepares it if that is not done, puts it live and moves everyone at once; then the ladders that read this one. */
    publish: async (ladderId: string, versionId?: string): Promise<VersionMoves> => {
      const started = await start(ladderId, versionId);
      await workOut(started);
      let moves = await swap(started);
      for (; moves === false; moves = await swap(started)) {
        // They left the ladder, or are gone: evaluating them says which, and takes them off it or works them out.
        const left = await within(undefined, (store) => store.standingWithoutNext(ladderId, started.versionId, pageSize));
        await evaluate(started.subjectType, left);
        const still = await within(undefined, (store) => store.standingWithoutNext(ladderId, started.versionId, pageSize));
        if (still.length > 0 && still[0] === left[0]) throw new Error(`ladder ${ladderId}: subject ${still[0]} stands on it and can't be worked out`);
      }
      const readers = await within(undefined, (store) => readersOf(store, ladderId));
      try {
        await rebuild(readers); // a reader deleted meanwhile has nobody left to evaluate
      } catch (error) {
        throw new LaddersBehindError(started.versionId, readers, error);
      }
      return { versionId: started.versionId, moves };
    },

    /** Makes the version that is waiting a draft again. */
    withdraw: (ladderId: string, tx?: DrizzleTx): Promise<void> =>
      within(tx, async (store, own) => {
        await ladderOf(store, ladderId);
        const waiting = await versionIn(store, ladderId, 'waiting');
        if (!waiting) throw new ConflictError('no version is waiting to go live, so there is none to withdraw', { code: 'ladder_nothing_waiting' });
        await versions.withdraw(waiting.versionId, own);
        await store.deleteNext(ladderId);
      }),

    /**
     * Ends the live version with nothing after it: everyone leaves. What was worked out for a waiting version goes too,
     * since it counted moves that no longer count. Returns the ladders that read this one: rebuild them after the commit.
     */
    retire: (ladderId: string, tx?: DrizzleTx): Promise<{ readers: readonly string[] }> =>
      within(tx, async (store, own) => {
        await ladderOf(store, ladderId);
        const live = await versionIn(store, ladderId, 'live');
        if (!live) throw new ConflictError('no version is live, so there is none to retire', { code: 'ladder_not_live' });
        const { liveUntil } = await versions.retire(live.versionId, own);
        await store.exitAll(ladderId, live.versionId, liveUntil as Date);
        return { readers: await readersOf(store, ladderId) };
      }),

    evaluate,
    rebuild,

    /** For subjects that are deleted: everything about them goes, with no `exit`, because they did not leave. */
    forget: async (subjectType: string, subjectIds: readonly string[], tx?: DrizzleTx): Promise<void> => {
      known(subjectType);
      await within(tx, async (store) => {
        await store.ladders(await store.laddersWithRowsOf(subjectType, subjectIds), 'SHARE');
        await store.forget(subjectType, subjectIds);
      });
    },

    /** Forgets the subjects a cascade or a script deleted. How many it found. */
    sweep: async (): Promise<number> => {
      let gone = 0;
      for (const subjectType of await within(undefined, (store) => store.subjectTypes())) {
        const list = (after: string | null) => within(undefined, (store) => store.subjectsWithRows(subjectType, after, pageSize));
        for await (const ids of pagesOf(list, pageSize)) {
          gone += await within(undefined, async (store, tx) => {
            await store.ladders(await store.laddersWithRowsOf(subjectType, ids), 'SHARE');
            const existing = await registry.lockExisting(subjectType, ids, tx);
            const missing = ids.filter((id) => !existing.has(id));
            if (missing.length > 0) await store.forget(subjectType, missing);
            return missing.length;
          });
        }
      }
      return gone;
    },

    /** Deletes ladders whole. Ones that read each other go together; one that another ladder still reads is refused. */
    delete: (ladderIds: readonly string[], tx?: DrizzleTx): Promise<void> =>
      within(tx, async (store) => {
        await store.ladders(ladderIds, 'UPDATE');
        try {
          await store.deleteLadders(ladderIds);
        } catch (error) {
          if (constraintViolationOf(error)?.code !== 'still_referenced') throw error;
          throw new ConflictError('another ladder reads one of its tiers, in a version it has or had: delete the two together', { code: 'ladder_is_read', cause: error });
        }
      }),
  };
}

/**
 * The version a `prepare` or a `publish` began with, and what it counts on. Where it puts people was worked out from
 * what this freeze says and from their moves under this live version: a version that was withdrawn and frozen again
 * keeps its id, and a retirement deletes what was worked out so far.
 */
interface Started {
  readonly ladderId: string;
  readonly subjectType: string;
  readonly versionId: string;
  readonly frozenAt: string;
  readonly liveVersionId: string | null;
}

/** A ladder an evaluation shares: its versions, and the trees of those in force. */
interface Held extends LadderRow {
  readonly versions: readonly VersionRow[];
  readonly trees: ReadonlyMap<string, VersionTree>;
}

/** Thrown inside a swap to undo it. */
class NotWorkedOut extends Error {}

const isInForce = ({ state }: VersionRow): boolean => state === 'live' || state === 'waiting';
const isOn = (on: ReadonlyMap<string, readonly OnLadder[]>, subjectId: string, ladderId: string): boolean =>
  on.get(subjectId)?.some((each) => each.ladderId === ladderId) ?? false;

/** A ladder under its live version, or the one that is waiting, as `placeSubjects` takes it. */
function asLadder({ id, mode, versions, trees }: Held, state: 'live' | 'waiting'): Ladder | null {
  const version = versions.find((each) => each.state === state);
  if (!version) return null;
  const past = versions.filter((each) => each !== version && (each.state === 'past' || each.state === 'live'));
  return { id, mode, versionId: version.versionId, tiers: trees.get(version.versionId) ?? [], past };
}

const changedMeanwhile = () =>
  new ConflictError(
    'the ladder changed while this version was being published: someone withdrew the version, or retired the one that was live. Look at what it says now, and publish it again',
    { code: 'ladder_changed' },
  );

const liveIn = (versions: readonly VersionRow[]): string | null => versions.find(({ state }) => state === 'live')?.versionId ?? null;

/** It went live: asked for by its id, or put there by another publish while this one was on its way. */
function refuseOnceLive({ number, state }: VersionRow): void {
  if (state === 'live') {
    throw new ConflictError(`version ${number} is live already: if its publish stopped after that, rebuild the ladders that read this one`, { code: 'ladder_version_is_live' });
  }
  if (state === 'past') throw new ConflictError(`version ${number} is past: make a new draft from it and publish that`, { code: 'ladder_version_is_past' });
}

function assertStillWaiting(versions: readonly VersionRow[], { versionId, frozenAt, liveVersionId }: Started): void {
  const version = versions.find((each) => each.versionId === versionId);
  if (version) refuseOnceLive(version);
  if (version?.state !== 'waiting' || version.frozenAt !== frozenAt || liveIn(versions) !== liveVersionId) throw changedMeanwhile();
}

async function* pagesOf(list: (after: string | null) => Promise<readonly string[]>, size: number): AsyncGenerator<readonly string[]> {
  for (let after: string | null = null; ; ) {
    const ids = await list(after);
    if (ids.length > 0) yield ids;
    if (ids.length < size) return;
    after = ids.at(-1) as string;
  }
}

function isDeadlock(error: unknown): boolean {
  for (let at = error; typeof at === 'object' && at !== null; at = (at as { cause?: unknown }).cause) {
    if ((at as { code?: unknown }).code === '40P01') return true;
  }
  return false;
}
