/** `placeSubjects` called as the store calls it, for what the app in memory (`an-app.ts`) can't show. */
import { describe, expect, it } from 'bun:test';

import { placeSubjects, type ConditionKind, type Ladder, type LeafCondition, type PlaceSubjectsInput } from '../../../../../runtime/subsystems/ladders/core';

const holds: Pick<ConditionKind, 'read'> = {
  read: async (rows, subjectIds) => new Map(rows.map(({ id }) => [id, new Map(subjectIds.map((subject) => [subject, { reading: 'met' }]))])),
};
/** An app's own kind that asks another ladder about Bronze. */
interface AsksBronze extends LeafCondition {
  readonly tierId: string;
}
const bronze: AsksBronze = { id: 'asks', kind: 'bronze', tierId: 'Bronze' };
const asksBronze = (question: 'conditionsHold' | 'standsAtOrAbove'): Pick<ConditionKind<AsksBronze>, 'read'> => ({
  read: async (rows, subjectIds, { ladders }) =>
    new Map(rows.map(({ id, tierId }) => [id, new Map(subjectIds.map((subject) => [subject, { reading: ladders[question](tierId, subject) }]))])),
});
const tier = (id: string, conditions: LeafCondition | null) => ({ id, versionTierId: `${id} in v`, conditions });
const program: Ladder = { id: 'program', mode: 'independent', versionId: 'v', past: [], tiers: [tier('Bronze', { id: 'joined', kind: 'holds' })] };
const pipeline: Ladder = { id: 'pipeline', mode: 'sequential', versionId: 'v', past: [], tiers: [tier('Screening', bronze), tier('Hired', null)] };

/** Ada stands at Bronze, and is on both ladders. */
const place = (ladders: readonly Ladder[], kinds: PlaceSubjectsInput['kinds']) =>
  placeSubjects({
    subjectIds: ['ada'],
    ladders,
    on: new Map([['ada', ladders.map(({ id }) => ({ ladderId: id, byOwner: false }))]]),
    events: new Map([['program', new Map([['ada', [{ number: 1, versionId: 'v', move: 'enter', fromTierId: null, toTierId: 'Bronze' }]]])]]),
    kinds,
    context: { at: new Date(0), subjectType: 'application', fieldTypes: new Map(), tx: undefined as never, fields: async () => new Map() },
  });

describe("an app's own kind that asks about a tier", () => {
  for (const question of ['conditionsHold', 'standsAtOrAbove'] as const) {
    for (const ladders of [[program, pipeline], [pipeline, program]]) {
      const order = ladders.map(({ id }) => id).join(' before ');
      it(`${question}, ${order}: without readsTier it is an error, and never an answer from a ladder nobody has worked out`, async () => {
        await expect(place(ladders, { holds, bronze: asksBronze(question) })).rejects.toThrow(
          'a condition asked about tier Bronze, whose ladder is not worked out yet: its kind must name the tier in readsTier',
        );
      });
      it(`${question}, ${order}: with it the other ladder is worked out first, and stays as it was`, async () => {
        const placed = await place(ladders, { holds, bronze: { ...asksBronze(question), readsTier: (row) => (row as AsksBronze).tierId } });
        expect(placed.map(({ ladderId, tierId, move }) => [ladderId, tierId, move?.move ?? null])).toEqual([
          ['program', 'Bronze', null],
          ['pipeline', 'Hired', 'enter'],
        ]);
      });
    }
  }
});

it('a subject whose tier the version dropped moves because of the version, whatever its conditions read', async () => {
  const next: Ladder = {
    ...program,
    versionId: 'v2',
    past: [{ versionId: 'v', tierIds: ['Bronze'] }],
    tiers: [tier('Silver', { id: 'joined', kind: 'holds' })],
  };
  expect(await place([next], { holds })).toEqual([
    {
      ladderId: 'program',
      subjectId: 'ada',
      tierId: 'Silver',
      move: { number: 2, versionId: 'v2', move: 'advance', fromTierId: 'Bronze', toTierId: 'Silver', causes: [{ because: 'version' }] },
    },
  ]);
});
