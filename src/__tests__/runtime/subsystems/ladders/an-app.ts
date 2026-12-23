/**
 * An app in memory, for the tests: subjects with facts, ladders with versions, and the moves so far. It does what the
 * database half of the engine does around `placeSubjects`: asks who is on which ladder, and keeps the events.
 *
 * A condition is a `fact`: it reads whatever the app says of the subject, and `unmet` when the app says nothing.
 */
import {
  LADDER_MODES,
  passedGates,
  placeSubjects,
  tierKind,
  type Cause,
  type Condition,
  type ConditionKind,
  type Ladder,
  type LadderModeName,
  type LeafCondition,
  type MembershipMove,
  type OnLadder,
  type Reading,
  type TierCondition,
  type TierOrder,
  type TierQuestionName,
} from '../../../../../runtime/subsystems/ladders/core';

/** Its tiers, lowest first, each with its conditions. A string is the name of one fact. */
export type Version = Readonly<Record<string, Condition | string | null>>;

export interface LadderIs {
  readonly mode: LadderModeName;
  /** Only the subjects whose reference of that name points at `owner`. Left out: every subject. */
  readonly through?: { readonly reference: string; readonly owner: string };
  readonly version?: Version;
}

interface FactCondition extends LeafCondition {
  readonly kind: 'fact';
  readonly fact: string;
}

export const fact = (name: string): FactCondition => ({ id: name, kind: 'fact', fact: name });
export const allOf = (...of: Condition[]): Condition => ({ id: `all_of(${of.map((c) => c.id)})`, kind: 'all_of', of });
export const noneOf = (...of: Condition[]): Condition => ({ id: `none_of(${of.map((c) => c.id)})`, kind: 'none_of', of });
/** Whether the conditions of another ladder's tier hold, or whether the subject stands there or above. */
export const tier = (tierId: string, asks: TierQuestionName = 'conditions_hold'): TierCondition => ({
  id: `${tierId} ${asks}`,
  kind: 'tier',
  tierId,
  asks,
});

interface Stored {
  readonly is: LadderIs;
  /** Every version that went live, oldest first. */
  readonly past: { id: string; tiers: Version }[];
  live: { id: string; tiers: Version } | null;
}

export class AnApp {
  private readonly facts = new Map<string, Record<string, Reading>>();
  private readonly references = new Map<string, Record<string, string | null>>();
  private readonly ladders = new Map<string, Stored>();
  readonly events = new Map<string, Map<string, MembershipMove[]>>();
  /** What each kind was asked, so a test can count the reads. */
  readonly reads: { kind: string; conditions: number; subjects: number }[] = [];

  constructor(ladders: Readonly<Record<string, LadderIs>>, subjects: Readonly<Record<string, Readonly<Record<string, string | null>>>>) {
    for (const [subjectId, references] of Object.entries(subjects)) this.references.set(subjectId, { ...references });
    for (const [ladderId, is] of Object.entries(ladders)) {
      this.ladders.set(ladderId, { is, past: [], live: null });
      this.events.set(ladderId, new Map());
      if (is.version) this.goLive(ladderId, is.version);
    }
  }

  /** The facts about a subject from now on. The ones not named stay as they were. */
  say(subjectId: string, facts: Readonly<Record<string, Reading>>): this {
    this.facts.set(subjectId, { ...this.facts.get(subjectId), ...facts });
    return this;
  }
  /** Points a subject's reference at another owner, or at none. */
  refer(subjectId: string, reference: string, owner: string | null): this {
    this.references.set(subjectId, { ...this.references.get(subjectId), [reference]: owner });
    return this;
  }

  /** Places the subjects on every ladder that is theirs. What moved, as sentences. */
  async evaluate(...subjectIds: string[]): Promise<string[]> {
    const placed = await this.place(subjectIds.length > 0 ? subjectIds : [...this.references.keys()], (ladderId) => this.liveLadder(ladderId));
    return placed.flatMap(({ ladderId, subjectId, move }) => (move ? [this.record(ladderId, subjectId, move)] : []));
  }

  /** Where a version would put everyone: what is worked out while it waits. */
  async workOut(ladderId: string, tiers: Version): Promise<Record<string, string | null>> {
    const placed = await this.place([...this.references.keys()], (id) => (id === ladderId ? this.asLadder(id, this.nextVersion(id, tiers)) : this.liveLadder(id)));
    return Object.fromEntries(placed.filter((p) => p.ladderId === ladderId).map((p) => [p.subjectId, p.tierId]));
  }

  /** Works a version out, then makes it the live one: everyone whose tier differs moves, because of the version. */
  async publish(ladderId: string, tiers: Version): Promise<string[]> {
    const version = this.nextVersion(ladderId, tiers);
    const placed = await this.place([...this.references.keys()], (id) => (id === ladderId ? this.asLadder(id, version) : this.liveLadder(id)));
    this.goLive(ladderId, tiers);
    return placed
      .filter((p) => p.ladderId === ladderId)
      .flatMap(({ subjectId, move }) => (move ? [this.record(ladderId, subjectId, { ...move, causes: [{ because: 'version' }] })] : []));
  }

  /** Ends the live version with nothing after it: everyone leaves. */
  retire(ladderId: string): string[] {
    const ladder = this.stored(ladderId);
    const versionId = ladder.live?.id as string;
    ladder.live = null;
    return [...(this.events.get(ladderId) ?? [])].flatMap(([subjectId, events]) => {
      const last = events.at(-1);
      if (!last?.toTierId) return [];
      const move = { number: last.number + 1, versionId, move: 'exit', fromTierId: last.toTierId, toTierId: null, causes: [{ because: 'version' }] } as const;
      return [this.record(ladderId, subjectId, move)];
    });
  }

  standsAt(ladderId: string, subjectId: string): string | null {
    return this.eventsOf(ladderId, subjectId).at(-1)?.toTierId ?? null;
  }
  passed(ladderId: string, subjectId: string): string[] {
    return [...passedGates(this.eventsOf(ladderId, subjectId), this.versions(ladderId))];
  }
  eventsOf(ladderId: string, subjectId: string): readonly MembershipMove[] {
    return this.events.get(ladderId)?.get(subjectId) ?? [];
  }
  /** Every version that went live, oldest first. */
  versions(ladderId: string): readonly TierOrder[] {
    return this.stored(ladderId).past.map(orderOf);
  }

  private async place(subjectIds: readonly string[], ladderOf: (ladderId: string) => Ladder | null) {
    return placeSubjects({
      subjectIds,
      ladders: [...this.ladders.keys()].flatMap((ladderId) => ladderOf(ladderId) ?? []),
      on: new Map(subjectIds.map((subjectId) => [subjectId, this.laddersOf(subjectId)])),
      events: new Map([...this.events].map(([ladderId, bySubject]) => [ladderId, new Map([...bySubject].map(([id, events]) => [id, this.asked(ladderId, events)]))])),
      kinds: { fact: this.factKind, tier: tierKind(undefined as never) },
      context: { at: new Date(0), subjectType: 'application', fieldTypes: new Map(), tx: undefined as never, fields: async () => new Map() },
    });
  }
  /** What the engine is promised: everything since the last `enter`, or only the latest event. */
  private asked(ladderId: string, events: readonly MembershipMove[]): readonly MembershipMove[] {
    if (!LADDER_MODES[this.stored(ladderId).is.mode].remembers) return events.slice(-1);
    return events.slice(events.findLastIndex((event) => event.move === 'enter'));
  }
  /** The registry's answer. */
  private laddersOf(subjectId: string): readonly OnLadder[] {
    return [...this.ladders].flatMap(([ladderId, { is }]): OnLadder[] => {
      if (!is.through) return [{ ladderId, byOwner: false }];
      return this.references.get(subjectId)?.[is.through.reference] === is.through.owner ? [{ ladderId, byOwner: true }] : [];
    });
  }
  private readonly factKind: Pick<ConditionKind<FactCondition>, 'read'> = {
    read: async (rows, subjectIds) => {
      this.reads.push({ kind: 'fact', conditions: rows.length, subjects: subjectIds.length });
      return new Map(
        rows.map((row) => [
          row.id,
          new Map(
            subjectIds.flatMap((id) => {
              const reading = this.facts.get(id)?.[row.fact];
              return reading ? [[id, { reading, source: { type: 'note', id: `${id}'s ${row.fact}` } }] as const] : [];
            }),
          ),
        ]),
      );
    },
  };

  private stored(ladderId: string): Stored {
    return this.ladders.get(ladderId) as Stored;
  }
  private goLive(ladderId: string, tiers: Version): void {
    const version = this.nextVersion(ladderId, tiers);
    const ladder = this.stored(ladderId);
    ladder.past.push(version);
    ladder.live = version;
  }
  private nextVersion(ladderId: string, tiers: Version) {
    return { id: `${ladderId} v${this.stored(ladderId).past.length + 1}`, tiers };
  }
  private liveLadder(ladderId: string): Ladder | null {
    const { live } = this.stored(ladderId);
    return live && this.asLadder(ladderId, live);
  }
  private asLadder(ladderId: string, version: { id: string; tiers: Version }): Ladder {
    const { is, past } = this.stored(ladderId);
    return {
      id: ladderId,
      mode: is.mode,
      versionId: version.id,
      past: past.filter(({ id }) => id !== version.id).map(orderOf),
      tiers: Object.entries(version.tiers).map(([id, conditions]) => ({
        id,
        versionTierId: `${version.id} ${id}`,
        conditions: typeof conditions === 'string' ? fact(conditions) : conditions,
      })),
    };
  }
  private record(ladderId: string, subjectId: string, move: MembershipMove): string {
    const ladder = this.events.get(ladderId) as Map<string, MembershipMove[]>;
    ladder.set(subjectId, [...(ladder.get(subjectId) ?? []), move]);
    const ends = [move.fromTierId, move.toTierId].filter((end) => end !== null).join(' → ');
    const why = move.causes.length > 0 ? `, because ${move.causes.map(inWords).join(' and ')}` : '';
    return `${subjectId}, ${ladderId}: ${move.move} ${ends}${why}`;
  }
}

const orderOf = ({ id, tiers }: { id: string; tiers: Version }): TierOrder => ({ versionId: id, tierIds: Object.keys(tiers) });

const WORDS: { readonly [K in Cause['because']]: (cause: Extract<Cause, { because: K }>) => string } = {
  condition: (cause) => `${cause.conditionId} is ${cause.reading}`,
  version: () => 'of the version',
  owner: () => 'of its owner',
};
const inWords = (cause: Cause): string => (WORDS[cause.because] as (cause: Cause) => string)(cause);
