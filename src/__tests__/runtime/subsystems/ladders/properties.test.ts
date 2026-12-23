/**
 * What must hold for any tree, ladder, version and history (ADR-050). The cases are random and can be repeated: see
 * `random.ts`. A failure prints the seed and the smallest case it found.
 */
import { describe, expect, it } from 'bun:test';

import {
  decisiveConditions,
  evaluationOrder,
  LadderLoopError,
  READINGS,
  readingOf,
  type Condition,
  type GroupKindName,
  type MembershipEvent,
  type Reading,
  type TierOrder,
} from '../../../../../runtime/subsystems/ladders/core';
import { leavesOf } from '../../../../../runtime/subsystems/ladders/conditions';
import { AnApp, type Version } from './an-app';
import { Draw, forAll } from './random';

type Facts = Readonly<Record<string, Reading>>;
const under = (facts: Facts) => (id: string) => facts[id] ?? 'unmet';

/** A tree up to four levels deep. Every leaf has its own id. */
function aTree(draw: Draw, ids = { next: 1 }, depth = 0): Condition {
  if (depth === 3 || !draw.chance()) return { id: `x${ids.next++}`, kind: 'fact' };
  const kind = draw.oneOf<GroupKindName>(['all_of', 'any_of', 'none_of', 'at_least']);
  const of = draw.list(1, 3, () => aTree(draw, ids, depth + 1));
  return kind === 'at_least' ? { id: kind, kind, count: 1 + draw.number(of.length - 1), of } : { id: kind, kind, of };
}
const someFacts = (draw: Draw, names: readonly string[]): Facts => Object.fromEntries(names.map((name) => [name, draw.oneOf(READINGS)]));
const aTreeWithFacts = (draw: Draw) => {
  const tree = aTree(draw);
  const leaves = leavesOf(tree).map(({ id }) => id);
  return { tree, facts: someFacts(draw, leaves), others: someFacts(draw, leaves), agesOut: leaves.filter(() => draw.chance()) };
};

describe('any tree of conditions', () => {
  it('losing evidence can only make it unmet: it never opens a gate, and never refuses one', () =>
    forAll(aTreeWithFacts, ({ tree, facts, agesOut }) => {
      const later = { ...facts, ...Object.fromEntries(agesOut.map((id) => [id, 'unmet' as const])) };
      expect([readingOf(tree, under(facts)), 'unmet']).toContain(readingOf(tree, under(later)));
    }));

  it('the decisive conditions are enough: whatever the others read, met stays met, refuted stays refuted, unmet is still not met', () =>
    forAll(aTreeWithFacts, ({ tree, facts, others }) => {
      const reading = readingOf(tree, under(facts));
      const kept = Object.fromEntries(decisiveConditions(tree, under(facts)).map(({ id }) => [id, facts[id] as Reading]));
      const then = readingOf(tree, under({ ...others, ...kept }));
      if (reading === 'unmet') expect(then).not.toBe('met');
      else expect(then).toBe(reading);
    }));

  it('at_least 1 is any_of, at_least all is all_of, and none_of is any_of the other way round', () =>
    forAll(
      (draw) => {
        const ids = { next: 1 };
        const of = draw.list(1, 4, () => aTree(draw, ids, 1));
        return { of, facts: someFacts(draw, of.flatMap(leavesOf).map(({ id }) => id)) };
      },
      ({ of, facts }) => {
        const read = (kind: GroupKindName, count?: number) => readingOf({ id: 'group', kind, count, of }, under(facts));
        expect(read('at_least', 1)).toBe(read('any_of'));
        expect(read('at_least', of.length)).toBe(read('all_of'));
        expect(read('none_of')).toBe(({ met: 'refuted', unmet: 'unmet', refuted: 'met' } as const)[read('any_of')]);
      },
    ));
});

// ---- Histories: one subject, one ladder, versions that come and go.

const POOL = ['A', 'B', 'C', 'D', 'E', 'F'];
type Step =
  | { readonly facts: Facts }
  | { readonly publish: readonly string[] }
  | { readonly retire: true }
  | { readonly belongs: boolean };
interface History {
  readonly first: readonly string[];
  readonly steps: readonly Step[];
}
const aHistory = (draw: Draw): History => ({
  first: draw.some(POOL, 1),
  steps: draw.list(1, 14, () => {
    const kind = draw.number(9);
    if (kind <= 6) return { facts: someFacts(draw, POOL) };
    if (kind === 7) return { publish: draw.some(POOL, 1) };
    return kind === 8 ? { belongs: draw.chance() } : { retire: true };
  }),
});
/** Each tier's gate is the fact of the same name; a sequential ladder's last tier has none. */
const aVersion = (tiers: readonly string[], mode: 'independent' | 'sequential'): Version =>
  Object.fromEntries(tiers.map((id, i) => [id, mode === 'sequential' && i === tiers.length - 1 ? null : id]));

/** Goes through a history step by step, and calls `check` after each. */
async function live(mode: 'independent' | 'sequential', history: History, check: (now: Now) => void | Promise<void>): Promise<void> {
  const app = new AnApp({ ladder: { mode, through: { reference: 'owner', owner: 'us' }, version: aVersion(history.first, mode) } }, { ada: { owner: 'us' } });
  let [facts, tiers, belongs]: [Facts, readonly string[] | null, boolean] = [{}, history.first, true];
  for (const step of [{ facts: {} }, ...history.steps]) {
    const before = app.standsAt('ladder', 'ada');
    if ('facts' in step) app.say('ada', (facts = step.facts));
    if ('belongs' in step) app.refer('ada', 'owner', (belongs = step.belongs) ? 'us' : 'them');
    if ('retire' in step && tiers) app.retire('ladder');
    if ('retire' in step) tiers = null;
    if ('publish' in step) await app.publish('ladder', aVersion((tiers = step.publish), mode));
    else await app.evaluate();
    await check({ app, facts, tiers, belongs, before, after: app.standsAt('ladder', 'ada'), events: app.eventsOf('ladder', 'ada') });
  }
}
interface Now {
  readonly app: AnApp;
  readonly facts: Facts;
  readonly tiers: readonly string[] | null;
  readonly belongs: boolean;
  readonly before: string | null;
  readonly after: string | null;
  readonly events: readonly MembershipEvent[];
}

/**
 * The second definition of a passed gate, told gate by gate instead of move by move. Look at the last time the subject
 * stood on the gate or above it: above it, the gate is passed; on it, it is open. A time is a version and a tier, and
 * a tier stood on through three versions is three times. A place between two tiers is a half: where a subject stood
 * whose tier was dropped.
 */
function passedGateByGate(events: readonly MembershipEvent[], versions: readonly TierOrder[]): string[] {
  const placeIn = (at: number, tier: string): number => {
    const tiers = versions[at]?.tierIds as readonly string[];
    if (tiers.includes(tier)) return tiers.indexOf(tier);
    const before = versions[at - 1]?.tierIds as readonly string[];
    const highest = before.slice(0, before.indexOf(tier)).reverse().find((below) => tiers.includes(below));
    return highest === undefined ? -0.5 : tiers.indexOf(highest) + 0.5;
  };
  const versionOf = (event: MembershipEvent) => versions.findIndex(({ versionId }) => versionId === event.versionId);
  const sinceItEntered = events.slice(events.map(({ move }) => move).lastIndexOf('exit') + 1);
  const times = sinceItEntered.flatMap((event, i) => {
    const next = sinceItEntered[i + 1];
    const until = next ? versionOf(next) : versions.length - 1;
    const through = Array.from({ length: until - versionOf(event) + 1 }, (_, n) => versionOf(event) + n);
    return through.map((at) => ({ at, place: placeIn(at, event.toTierId as string) }));
  });
  return (versions.at(-1)?.tierIds ?? []).filter((gate) => {
    const rankIn = (at: number) => versions[at]?.tierIds.indexOf(gate) as number;
    const last = times.filter(({ at, place }) => rankIn(at) >= 0 && place >= rankIn(at)).at(-1);
    return last !== undefined && last.place > rankIn(last.at);
  });
}

describe('any history of a subject, over versions that insert, drop and reorder tiers', () => {
  it('sequential: on the ladder it stands on exactly one tier of the live version; off it, on none', () =>
    forAll(aHistory, (history) =>
      live('sequential', history, ({ tiers, belongs, after }) => {
        if (tiers && belongs) expect(tiers).toContain(after as string);
        else expect(after).toBeNull();
      }),
    ));

  it('sequential: with nothing refuted it never moves back, unless a version took away the tier at the top', () =>
    forAll(
      (draw) => {
        const { first, steps } = aHistory(draw);
        const kindly = (facts: Facts): Facts => Object.fromEntries(Object.entries(facts).map(([name, r]) => [name, r === 'refuted' ? 'unmet' : r]));
        return { first, steps: steps.map((step) => ('facts' in step ? { facts: kindly(step.facts) } : step)) };
      },
      (history) =>
        live('sequential', history, ({ tiers, before, events, after }) => {
          if (events.at(-1)?.move !== 'regress' || before === after) return;
          expect(tiers).not.toContain(before as string);
          expect(after).toBe(tiers?.at(-1) as string);
        }),
    ));

  it('sequential: the gates its own events say it passed are the ones a second definition gives', () =>
    forAll(aHistory, (history) =>
      live('sequential', history, ({ app, events }) => {
        expect(app.passed('ladder', 'ada')).toEqual(passedGateByGate(events, app.versions('ladder')));
      }),
    ));

  it('sequential: what stops it is a gate that is refuted, or one that is neither met nor passed; none below it is', () =>
    forAll(aHistory, (history) =>
      live('sequential', history, ({ app, facts, tiers, after }) => {
        if (!tiers || after === null) return;
        const passed = app.passed('ladder', 'ada');
        const open = (gate: string) => facts[gate] === 'met' || (facts[gate] !== 'refuted' && passed.includes(gate));
        const at = tiers.indexOf(after);
        expect(tiers.slice(0, at).filter((gate) => !open(gate))).toEqual([]);
        expect(at === tiers.length - 1 || !open(after)).toBe(true);
      }),
    ));

  it('independent: it stands on the highest tier that is met now, whatever came before', () =>
    forAll(aHistory, (history) =>
      live('independent', history, ({ facts, tiers, belongs, after }) => {
        const met = belongs ? (tiers ?? []).filter((id) => facts[id] === 'met') : [];
        expect(after).toBe(met.at(-1) ?? null);
      }),
    ));

  for (const mode of ['independent', 'sequential'] as const) {
    it(`${mode}: asking twice moves nobody, and the events are a chain: numbered from 1, each from where the last one ended`, () =>
      forAll(aHistory, (history) =>
        live(mode, history, async ({ app, events }) => {
          expect(await app.evaluate()).toEqual([]);
          for (const [i, event] of events.entries()) {
            expect(event.number).toBe(i + 1);
            expect(event.fromTierId).toBe(events[i - 1]?.toTierId ?? null);
            expect(event.fromTierId).not.toBe(event.toTierId);
            expect([event.move === 'enter', event.move === 'exit']).toEqual([event.fromTierId === null, event.toTierId === null]);
          }
        }),
      ));
  }
});

describe('any set of ladders that read each other', () => {
  const NAMES = ['a', 'b', 'c', 'd', 'e', 'f'];
  const readsAnything = (draw: Draw) => Object.fromEntries(draw.some(NAMES, 1).map((name, _i, all) => [name, all.filter(() => draw.number(4) === 4)]));

  it('either each is in one round, just after the last ladder it reads, or the loop it names is one', () =>
    forAll(readsAnything, (ladders) => {
      const reads = new Map(Object.entries(ladders));
      let rounds: readonly (readonly string[])[];
      try {
        rounds = evaluationOrder(reads);
      } catch (error) {
        if (!(error instanceof LadderLoopError)) throw error;
        for (const [i, name] of error.loop.entries()) expect(reads.get(name)).toContain(error.loop[(i + 1) % error.loop.length] as string);
        return;
      }
      expect(rounds.flat().sort()).toEqual([...reads.keys()].sort());
      const roundOf = (name: string) => rounds.findIndex((round) => round.includes(name));
      for (const [name, read] of reads) expect(roundOf(name)).toBe(Math.max(-1, ...read.map(roundOf)) + 1);
    }));
});

describe('the random cases themselves', () => {
  it('a failure prints its seed and a small case, and the same seed gives the same one', async () => {
    const failure = () =>
      forAll(
        (draw) => draw.list(0, 20, () => draw.number(100)),
        (numbers) => expect(numbers.some((n) => n >= 40)).toBe(false),
      ).then(
        () => 'it held',
        (error: Error) => error.message,
      );
    const message = await failure();
    expect(message).toMatch(/^failed on random case \d+ of LADDER_SEED=\d+\. The smallest case that fails:\n\[\s*40\s*\]\n/);
    expect(await failure()).toBe(message);
  });
});
