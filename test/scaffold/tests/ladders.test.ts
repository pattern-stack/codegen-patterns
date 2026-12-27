/**
 * The ladder engine on real Postgres (LADDER-1): every operation, for a project with a `tenant_id`, one with a
 * `workspace_id` and one with no tenants. After every test the rows must be sound (`unsound`).
 *
 * Until KEY-1, DDL-1 and VERSION-1 are merged it runs on hand-written tables (`../ladders-stand-in`).
 */
import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test';
import { sql } from 'drizzle-orm';

import { LadderDefinitionError, LadderNotReadyError, type LadderProblem } from '../../../runtime/subsystems/ladders/core';
import { asks, field, ladderApp, NORTH, SOUTH, type LadderApp } from '../ladders-stand-in/app';
import { d } from './_skip-guard';

const HIRING = [
  { name: 'Screening', conditions: field('reviewed', 'eq', true) },
  { name: 'Interview', conditions: field('score', 'gte', 70) },
  { name: 'Hired' },
];
const LOYALTY = [
  { name: 'Bronze', conditions: field('points', 'gte', 1) },
  { name: 'Silver', conditions: field('points', 'gte', 100) },
  { name: 'Gold', conditions: { kind: 'at_least', count: 1, of: [field('points', 'gte', '1000.50'), { kind: 'badge', badges: 2 }] } },
];
const problemsOf = async (work: Promise<unknown>): Promise<readonly LadderProblem[]> => {
  const error = await work.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  if (error instanceof LadderDefinitionError || error instanceof LadderNotReadyError) return error.problems;
  throw error ?? new Error('it was not refused');
};

for (const tenantColumn of ['tenant_id', 'workspace_id', null] as const) {
  d(`ladders, in a project with ${tenantColumn ?? 'no tenants'}`, () => {
    let app: LadderApp;
    beforeAll(async () => {
      app = await ladderApp(tenantColumn, { pageSize: 3 }); // small, so that everything takes several pages
    });
    afterAll(() => app.close());
    afterEach(async () => expect(await app.unsound()).toEqual({}));
    const north = (name: string, work: () => Promise<void>) => it(name, () => app.as(NORTH, work));
    const pipeline = (tiers: Parameters<LadderApp['owned']>[2] = HIRING) => app.owned('sequential', 'application', tiers, { through: true });
    const apply = (pipelineId: string | null, row: Record<string, unknown> = {}) => app.insert('applications', { pipeline_id: pipelineId, ...row });
    const change = async (id: string, row: Record<string, unknown>) => {
      await app.update('applications', id, row);
      return app.ladders.evaluate('application', [id]);
    };

    north('a hiring pipeline: in, on, stays when nothing says either way, back when it is refuted', async () => {
      const { ladderId, ownerId } = await pipeline();
      const ada = await apply(ownerId);
      await app.ladders.evaluate('application', [ada]);
      await change(ada, { reviewed: true });
      await change(ada, { reviewed: null });
      expect(await app.standsAt(ladderId, ada)).toBe('Interview');
      await change(ada, { score: 80 });
      await change(ada, { score: 10 });
      expect(await app.history(ladderId, ada)).toEqual([
        '1 enter Screening (owner)',
        '2 advance Interview (condition met)',
        '3 advance Hired (condition met)',
        '4 regress Interview (condition refuted)',
      ]);
    });

    north('a loyalty program: the highest tier that holds, and out when none does; an app has a kind of its own', async () => {
      const { ladderId } = await app.owned('independent', 'customer', LOYALTY);
      const cy = await app.insert('customers', { points: '150' });
      const evaluate = () => app.ladders.evaluate('customer', [cy]);
      await evaluate();
      await app.insertBadges(cy, 2);
      await evaluate();
      expect(await app.standsAt(ladderId, cy)).toBe('Gold');
      await app.run(sql`DELETE FROM badges WHERE subject_id = ${cy}::uuid`);
      await app.update('customers', cy, { points: '0' });
      const moves = await evaluate();
      expect(moves.filter((move) => move.ladderId === ladderId).map(({ move, number }) => [move, number])).toEqual([['exit', 3]]);
      expect(await app.history(ladderId, cy)).toEqual(['1 enter Silver (condition met)', '2 advance Gold (condition met)', '3 exit Gold (condition unmet, condition refuted, condition refuted, condition refuted)']);
    });

    north('a definition is given back as it was written, and a draft is a copy with the same tiers', async () => {
      const { ladderId } = await app.owned('sequential', 'application', null, { through: true });
      const gate = await app.owned('independent', 'application', [{ name: 'Cleared', conditions: field('city', 'is_set') }]);
      expect((await app.ladders.draft(ladderId)).tiers).toEqual([]);
      const written = {
        description: 'Two of three',
        tiers: [
          { name: 'Screening', conditions: { kind: 'all_of', of: [asks(gate.tiers.Cleared as string), { kind: 'none_of', of: [field('city', 'eq', 'nowhere')] }] } },
          { name: 'Interview', conditions: { kind: 'at_least', count: 2, of: [field('score', 'gte', 70), field('starts_on', 'gte', '2026-01-31'), { kind: 'badge', badges: 1 }] } },
          { name: 'Hired' },
        ],
      };
      const saved = await app.ladders.save(ladderId, written);
      expect({ description: saved.description, tiers: saved.tiers.map(({ id: _id, ...tier }) => tier) }).toEqual(written);
      await app.ladders.publish(ladderId);
      const { versionId, ...draft } = await app.ladders.draft(ladderId);
      expect(versionId).not.toBe(saved.versionId);
      expect(draft).toEqual({ description: written.description, tiers: saved.tiers });
      await expect(app.ladders.draft(ladderId)).rejects.toThrow('There is already a draft');
      // Saving again replaces it whole, and keeps the tiers it names.
      const [screening, , hired] = saved.tiers;
      const shorter = await app.ladders.save(ladderId, { tiers: [{ ...screening, name: 'First look' }, hired] as never });
      expect(shorter.tiers.map(({ id, name }) => [id, name])).toEqual([[screening?.id, 'First look'], [hired?.id, 'Hired']] as never);
      expect((await app.ladders.definition(saved.versionId)).tiers).toEqual(saved.tiers); // the one in force did not change
    });

    north('what can not be kept is refused, all of it at once and each with its place', async () => {
      const other = await pipeline();
      const { ladderId, tiers } = await pipeline();
      await app.ladders.draft(ladderId);
      const problems = await problemsOf(
        app.ladders.save(ladderId, {
          tiers: [
            { id: other.tiers.Hired, name: 'Borrowed' },
            { name: '', conditions: { kind: 'all_of', of: [field('scoer', 'gte', 1), { kind: 'field', field: 'score' }, { kind: 'fact' }] } },
            { name: 'Self', conditions: asks(tiers.Hired as string) },
          ],
        }),
      );
      expect(problems.map(({ path, message }) => `${path}: ${message}`)).toEqual([
        'tiers[0].id: that is not a tier of this ladder: leave the id out to add one',
        'tiers[1].name: a tier needs a name',
        "tiers[1].conditions.of[0]: 'application' has no field 'scoer' (it has: reviewed, score, city, starts_on, pipeline_id)",
        expect.stringContaining('tiers[1].conditions.of[1].operator: '),
        "tiers[1].conditions.of[2]: a condition's kind is one of all_of, any_of, none_of, at_least, field, tier, badge",
        'tiers[2].conditions: that is a tier of this ladder: a ladder can only ask about another one',
      ]);
      expect((await app.ladders.definition((await app.ladders.save(ladderId, { tiers: [] })).versionId)).tiers).toEqual([]);
    });

    north('a draft that makes no sense stays a draft, and is told everything', async () => {
      const { ladderId } = await app.owned('sequential', 'application', null, { through: true });
      await app.ladders.draft(ladderId);
      await app.ladders.save(ladderId, {
        tiers: [{ name: 'Open' }, { name: 'Empty', conditions: { kind: 'all_of', of: [] } }, { name: 'Many', conditions: { kind: 'at_least', count: 3, of: [field('city', 'is_set')] } }, { name: 'Last', conditions: field('city', 'is_set') }],
      });
      expect((await problemsOf(app.ladders.prepare(ladderId))).map(({ path, message }) => `${path}: ${message}`)).toEqual([
        "tiers[0].conditions: 'Open' has no conditions: only the last tier can do without",
        'tiers[1].conditions: the group is empty: add a condition, or remove it',
        'tiers[2].conditions: it asks for 3 of 1 conditions: ask for at most 1',
        'tiers[3].conditions: nothing reads the conditions of the last tier: put them on the tier before it, or add a tier after it',
      ]);
      const saved = await app.ladders.save(ladderId, { tiers: HIRING }); // still a draft
      expect((await app.ladders.publish(ladderId)).versionId).toBe(saved.versionId);
      await expect(app.ladders.publish(ladderId)).rejects.toThrow('there is nothing to publish: make a draft first');
    });

    north('a new version: prepare shows who would move and moves nobody; publish moves them at once', async () => {
      const { ladderId, ownerId, tiers } = await pipeline();
      const ids = await Promise.all(Array.from({ length: 8 }, (_, i) => apply(ownerId, { reviewed: true, score: i < 5 ? 90 : 50 })));
      await app.ladders.evaluate('application', ids);
      await app.ladders.draft(ladderId);
      const [screening, , hired] = HIRING.map((tier) => ({ ...tier, id: tiers[tier.name] as string }));
      await app.update('applications', ids[7] as string, { score: 95 }); // and nobody evaluated it yet
      const prepared = await (async () => {
        await app.ladders.save(ladderId, { tiers: [screening, { name: 'Trial', conditions: field('city', 'eq', 'here') }, hired] as never });
        return app.ladders.prepare(ladderId);
      })();
      const trial = (await app.ladders.definition(prepared.versionId)).tiers[1]?.id as string;
      expect(prepared.moves).toEqual([{ from: tiers.Interview as string, to: trial, subjects: 3 }]);
      expect(await app.history(ladderId, ids[7] as string)).toEqual(['1 enter Interview (condition met, owner)']);
      expect(await app.ladders.publish(ladderId)).toEqual(prepared);
      expect(await app.standsAt(ladderId, ids[7] as string)).toBe('Trial');
      expect(await app.standsAt(ladderId, ids[0] as string)).toBe('Hired');
      expect((await app.history(ladderId, ids[7] as string)).at(-1)).toBe('2 advance Trial (version)');
      expect(await app.history(ladderId, ids[0] as string)).toHaveLength(1); // whoever did not move keeps the day they got there
      expect(await app.run(sql`SELECT 1 FROM ladder_next_memberships WHERE ladder_id = ${ladderId}::uuid`)).toEqual([]);
    });

    north('a subject that moves, arrives, leaves or is deleted while a version waits', async () => {
      const { ladderId, ownerId, tiers } = await pipeline();
      const elsewhere = await pipeline();
      const [mover, leaver, gone] = [await apply(ownerId), await apply(ownerId), await apply(ownerId)];
      await app.ladders.evaluate('application', [mover, leaver, gone]);
      await app.ladders.draft(ladderId);
      // Its Screening asks something nobody has. Who passed the old one while this waited has passed it all the same.
      await app.ladders.save(ladderId, { tiers: [{ id: tiers.Screening, name: 'Screening', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }] });
      await app.ladders.prepare(ladderId);
      await change(mover, { reviewed: true });
      const newcomer = await apply(ownerId, { reviewed: true });
      await app.ladders.evaluate('application', [newcomer]);
      await change(leaver, { pipeline_id: elsewhere.ownerId });
      await app.run(sql`DELETE FROM applications WHERE id = ${gone}::uuid`); // by a script: nobody told the engine
      await app.ladders.publish(ladderId);
      expect(await app.ladders.sweep()).toBe(1);
      expect(await Promise.all([mover, newcomer, leaver, gone].map((id) => app.standsAt(ladderId, id)))).toEqual(['Hired', 'Hired', null, null]);
      expect(await app.history(ladderId, mover)).toEqual(['1 enter Screening (owner)', '2 advance Interview (condition met)', '3 advance Hired (version)']);
      expect(await app.history(elsewhere.ladderId, leaver)).toEqual(['1 enter Screening (owner)']);
      expect(await app.history(ladderId, gone)).toEqual([]); // forgotten, not "left"
    });

    north('someone who left or was deleted, and nobody told the engine: publish finds them before it goes live', async () => {
      const { ladderId, ownerId } = await pipeline();
      const elsewhere = await pipeline();
      const [stays, left, gone] = [await apply(ownerId), await apply(ownerId), await apply(ownerId)];
      await app.ladders.evaluate('application', [stays, left, gone]);
      await app.update('applications', left, { pipeline_id: elsewhere.ownerId });
      await app.run(sql`DELETE FROM applications WHERE id = ${gone}::uuid`);
      await app.ladders.draft(ladderId);
      await app.ladders.save(ladderId, { tiers: [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { name: 'Done' }] });
      await app.ladders.publish(ladderId);
      expect(await app.standsAt(ladderId, stays)).toBe('Intake');
      expect(await app.history(ladderId, left)).toEqual(['1 enter Screening (owner)', '2 exit Screening (owner)']);
      expect(await app.standsAt(elsewhere.ladderId, left)).toBe('Screening');
      expect(await app.history(ladderId, gone)).toEqual([]);
    });

    north('withdraw: a draft again, and nothing worked out is left; the live version never stopped', async () => {
      const { ladderId, ownerId } = await pipeline();
      const ada = await apply(ownerId, { reviewed: true });
      await app.ladders.evaluate('application', [ada]);
      await app.ladders.draft(ladderId);
      const { versionId } = await app.ladders.prepare(ladderId);
      await app.ladders.withdraw(ladderId);
      expect(await app.run(sql`SELECT 1 FROM ladder_next_memberships WHERE ladder_id = ${ladderId}::uuid`)).toEqual([]);
      expect((await app.ladders.save(ladderId, { tiers: HIRING })).versionId).toBe(versionId);
      await expect(app.ladders.withdraw(ladderId)).rejects.toThrow('no version is waiting to go live');
      expect(await app.standsAt(ladderId, ada)).toBe('Interview');
    });

    north('one version waiting and a newer draft beside it: publish asks which', async () => {
      const { ladderId } = await pipeline();
      await app.ladders.draft(ladderId);
      const { versionId } = await app.ladders.prepare(ladderId);
      const newer = await app.ladders.draft(ladderId);
      await expect(app.ladders.publish(ladderId)).rejects.toThrow('name the version you mean, or withdraw the one that is waiting');
      expect((await app.ladders.publish(ladderId, versionId)).versionId).toBe(versionId);
      expect((await app.ladders.publish(ladderId)).versionId).toBe(newer.versionId);
      await expect(app.ladders.publish(ladderId, versionId)).rejects.toThrow('version 2 is past: make a new draft from it');
    });

    north('retired and published again: everyone leaves, and starts afresh; what was worked out before does not count', async () => {
      const { ladderId, ownerId } = await pipeline();
      const ada = await apply(ownerId, { reviewed: true });
      await app.ladders.evaluate('application', [ada]);
      await app.update('applications', ada, { reviewed: null });
      await app.ladders.draft(ladderId);
      await app.ladders.prepare(ladderId); // under it she would stay at Interview
      expect(await app.ladders.retire(ladderId)).toEqual({ readers: [] });
      expect(await app.standsAt(ladderId, ada)).toBeNull();
      await app.ladders.publish(ladderId);
      expect(await app.history(ladderId, ada)).toEqual(['1 enter Interview (condition met, owner)', '2 exit Interview (version)', '3 enter Screening (version)']);
      await app.ladders.retire(ladderId);
      expect(await app.ladders.evaluate('application', [ada])).toEqual([]); // nothing in force to stand on
      await expect(app.ladders.retire(ladderId)).rejects.toThrow('no version is live');
      expect((await app.ladders.draft(ladderId)).tiers.map(({ name }) => name)).toEqual(['Screening', 'Interview', 'Hired']); // from the last one
    });

    north('a gate with one home: met, refused and aged out in two pipelines, and published for both', async () => {
      const gate = await app.owned('independent', 'application', [{ name: 'Cleared', conditions: field('reviewed', 'eq', true) }]);
      const gated = [{ name: 'Screening', conditions: asks(gate.tiers.Cleared as string) }, { name: 'Hired' }];
      const [one, two] = [await pipeline(gated), await pipeline(gated)];
      const [ada, bo] = [await apply(one.ownerId, { reviewed: true, score: 1 }), await apply(two.ownerId, { reviewed: true })];
      await app.ladders.evaluate('application', [ada, bo]);
      expect([await app.standsAt(one.ladderId, ada), await app.standsAt(two.ladderId, bo)]).toEqual(['Hired', 'Hired']);
      await change(ada, { reviewed: null });
      expect(await app.standsAt(one.ladderId, ada)).toBe('Hired');
      await change(bo, { reviewed: false });
      expect(await app.standsAt(two.ladderId, bo)).toBe('Screening');
      // The gate asks something else now. Neither pipeline changed, and both follow.
      await app.ladders.draft(gate.ladderId);
      await app.ladders.save(gate.ladderId, { tiers: [{ id: gate.tiers.Cleared, name: 'Cleared', conditions: field('score', 'is_empty') }] });
      await app.ladders.publish(gate.ladderId);
      expect([await app.standsAt(one.ladderId, ada), await app.standsAt(two.ladderId, bo)]).toEqual(['Screening', 'Hired']);
      expect(await app.ladders.retire(gate.ladderId)).toEqual({ readers: expect.arrayContaining([one.ladderId, two.ladderId]) as never });
    });

    north('a ladder that is read: its tier can not be dropped, nor read from nowhere, nor read in a circle', async () => {
      const gate = await app.owned('independent', 'application', [{ name: 'Seen', conditions: field('city', 'is_set') }, { name: 'Cleared', conditions: field('reviewed', 'eq', true) }]);
      const reader = await app.owned('independent', 'application', [{ name: 'Ready', conditions: asks(gate.tiers.Cleared as string) }]);
      const customers = await app.owned('independent', 'customer', LOYALTY);
      const draftOf = async (ladderId: string, tiers: Parameters<LadderApp['ladders']['save']>[1]['tiers']) => {
        await app.ladders.draft(ladderId).catch(() => null);
        await app.ladders.save(ladderId, { tiers });
        return problemsOf(app.ladders.prepare(ladderId));
      };
      const seen = { id: gate.tiers.Seen as string, name: 'Seen', conditions: field('city', 'is_set') };
      const cleared = { id: gate.tiers.Cleared as string, name: 'Cleared' };
      expect(await draftOf(gate.ladderId, [seen])).toEqual([
        { path: '', tierId: cleared.id, message: 'the application ladder (Ready) asks about this tier: this version drops it, so change that ladder first', ladderIds: [reader.ladderId] },
      ]);
      // It would keep the tier and leave it nothing to ask about.
      expect((await draftOf(gate.ladderId, [cleared, seen]))[0]?.message).toContain("'Cleared' has no conditions to ask about: ask stands_there_or_above");
      expect(await draftOf(gate.ladderId, [seen, { ...cleared, conditions: asks(reader.tiers.Ready as string) }])).toEqual([
        {
          path: '',
          tierId: null,
          message: expect.stringMatching(/^these ladders would read each other in a circle: the application ladder \((Ready|Seen … Cleared)\) → /) as never,
          ladderIds: expect.arrayContaining([gate.ladderId, reader.ladderId]) as never,
        },
      ]);
      expect((await draftOf(gate.ladderId, [seen, { ...cleared, conditions: asks(customers.tiers.Gold as string) }]))[0]?.message).toBe(
        "that ladder places each 'customer', and this one each 'application': point it at a ladder for the same",
      );
      await app.ladders.retire(reader.ladderId);
      expect((await draftOf(gate.ladderId, [seen, { ...cleared, conditions: asks(reader.tiers.Ready as string) }]))[0]?.message).toBe(
        'that tier is not in force on its ladder: publish it there first',
      );
    });

    north('delete: a ladder that is read is refused; the ones that read each other go together, whole', async () => {
      const gate = await app.owned('independent', 'application', [{ name: 'Cleared', conditions: field('reviewed', 'eq', true) }]);
      const reader = await app.owned('independent', 'application', [{ name: 'Ready', conditions: asks(gate.tiers.Cleared as string) }]);
      const third = await app.owned('independent', 'application', [{ name: 'Old', conditions: field('city', 'is_set') }]);
      const publish = async (ladderId: string, tier: { id?: string; name: string; conditions: ReturnType<typeof field> }) => {
        await app.ladders.draft(ladderId);
        await app.ladders.save(ladderId, { tiers: [tier] });
        await app.ladders.publish(ladderId);
      };
      const ada = await apply(null, { reviewed: true });
      await app.ladders.evaluate('application', [ada]);
      await expect(app.ladders.delete([gate.ladderId])).rejects.toThrow('another ladder reads one of its tiers');
      // Now the other way round: the reader's past version still reads the gate, and the gate reads the reader.
      await publish(reader.ladderId, { id: reader.tiers.Ready, name: 'Ready', conditions: field('city', 'is_empty') });
      await publish(gate.ladderId, { id: gate.tiers.Cleared, name: 'Cleared', conditions: asks(reader.tiers.Ready as string) });
      for (const one of [gate, reader]) await expect(app.ladders.delete([one.ladderId])).rejects.toThrow('another ladder reads one of its tiers');
      await app.ladders.delete([gate.ladderId, reader.ladderId]);
      const left = await app.run<{ count: number }>(sql`SELECT count(*)::int FROM ladder_version_tier_nodes n JOIN ladder_version_tiers t ON t.id = n.version_tier_id WHERE t.ladder_id IN (${gate.ladderId}::uuid, ${reader.ladderId}::uuid)`);
      expect(left).toEqual([{ count: 0 }]);
      expect(await app.run(sql`SELECT 1 FROM ladders WHERE id = ${third.ladderId}::uuid`)).toHaveLength(1);
      await app.run(sql`DELETE FROM programs WHERE ladder_id IN (${gate.ladderId}::uuid, ${reader.ladderId}::uuid)`);
    });

    north('forget and sweep: a deleted subject leaves nothing, and no exit', async () => {
      const { ladderId, ownerId } = await pipeline();
      const ids = await Promise.all(Array.from({ length: 5 }, () => apply(ownerId)));
      await app.ladders.evaluate('application', ids);
      const [told, ...untold] = ids;
      await app.run(sql`DELETE FROM applications WHERE id = ANY(${sql.param(ids)}::uuid[])`);
      await app.ladders.forget('application', [told as string]);
      expect(await app.history(ladderId, told as string)).toEqual([]);
      expect(await app.ladders.sweep()).toBe(untold.length);
      expect(await app.ladders.sweep()).toBe(0);
    });

    north('the wrong kind of subject erases nothing: an id that is no customer may be an application', async () => {
      const { ladderId, ownerId } = await pipeline();
      await app.owned('independent', 'customer', LOYALTY);
      const [ada, bo] = [await apply(ownerId), await apply(ownerId)];
      await app.ladders.evaluate('application', [ada, bo]);
      expect(await app.ladders.evaluate('customer', [ada])).toEqual([]);
      await app.ladders.forget('customer', [ada]);
      expect(await app.history(ladderId, ada)).toEqual(['1 enter Screening (owner)']);
      for (const work of [() => app.ladders.evaluate('applicant', [ada]), () => app.ladders.forget('applicant', [ada]), () => app.ladders.create({ mode: 'sequential', subjectType: 'applicant' })]) {
        await expect(work()).rejects.toThrow("'applicant' is no kind of subject here: there is 'application', 'customer'");
      }
      await app.run(sql`DELETE FROM applications WHERE id = ${bo}::uuid`);
      await app.ladders.evaluate('application', [bo]); // that one really is gone
      expect(await app.history(ladderId, bo)).toEqual([]);
    });

    if (tenantColumn) {
      north("another tenant's ladder, tier and subject are not there", async () => {
        const mine = await pipeline();
        const ada = await apply(mine.ownerId);
        await app.ladders.evaluate('application', [ada]);
        await app.as(SOUTH, async () => {
          await expect(app.ladders.draft(mine.ladderId)).rejects.toThrow(`ladder ${mine.ladderId} not found`);
          await expect(app.ladders.definition(mine.versionId)).rejects.toThrow('not found');
          const theirs = await pipeline();
          await app.ladders.draft(theirs.ladderId);
          const read = { tiers: [{ name: 'Screening', conditions: asks(mine.tiers.Hired as string, 'stands_there_or_above') }, { name: 'Hired' }] };
          // The database holds it too: the key names the tenant.
          await expect(app.ladders.save(theirs.ladderId, read)).rejects.toThrow();
          expect(await app.ladders.evaluate('application', [ada])).toEqual([]);
        });
        expect(await app.standsAt(mine.ladderId, ada)).toBe('Screening');
      });
      it('with no tenant in the request it refuses to work at all', async () => {
        expect(() => app.ladders.sweep()).toThrow('No requester context active');
      });
    }
  });
}
