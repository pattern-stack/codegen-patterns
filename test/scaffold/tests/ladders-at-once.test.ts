/**
 * The ladder engine when two things happen at once, or something stops half way (LADDER-1). Each test holds one
 * transaction open on purpose, where the other has to wait or notice: two promises started together can pass with no
 * lock at all. After every test the rows must be sound.
 */
import { afterAll, afterEach, beforeAll, expect, it } from 'bun:test';
import { sql } from 'drizzle-orm';

import { LaddersBehindError } from '../../../runtime/subsystems/ladders/core';
import type { DrizzleTx } from '../../../runtime/types/drizzle';
import { asks, field, ladderApp, NORTH, type LadderApp } from '../ladders-stand-in/app';
import { d } from './_skip-guard';

const HIRING = [
  { name: 'Screening', conditions: field('reviewed', 'eq', true) },
  { name: 'Interview', conditions: field('score', 'gte', 70) },
  { name: 'Hired' },
];

/** A place where something waits until the test lets it go on, and that says when it got there. */
function gate() {
  let open = () => {};
  let arrive = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  return { arrived, open, wait: () => (arrive(), opened) };
}
/** Whether it is still waiting a good while later. */
const isWaiting = async (work: Promise<unknown>) => (await Promise.race([work.then(() => 'done', () => 'done'), Bun.sleep(250).then(() => 'waiting')])) === 'waiting';

d('ladders, when two things happen at once', () => {
  let app: LadderApp;
  beforeAll(async () => {
    app = await ladderApp('tenant_id', { pageSize: 3 });
  });
  afterAll(() => app.close());
  afterEach(async () => {
    for (const name of Object.keys(app.during)) delete app.during[name as keyof typeof app.during];
    expect(await app.unsound()).toEqual({});
  });
  const north = (name: string, work: () => Promise<void>) => it(name, () => app.as(NORTH, work));
  const pipeline = (tiers: Parameters<LadderApp['owned']>[2] = HIRING) => app.owned('sequential', 'application', tiers, { through: true });
  const apply = (pipelineId: string | null, row: Record<string, unknown> = {}) => app.insert('applications', { pipeline_id: pipelineId, ...row });
  const evaluate = (...ids: string[]) => app.ladders.evaluate('application', ids);
  /** A transaction that has done `work` and is held open until `commit`. */
  const held = async (work: (tx: DrizzleTx) => Promise<unknown>) => {
    const open = gate();
    const done = app.db.transaction(async (tx) => {
      await work(tx as unknown as DrizzleTx);
      await open.wait();
    });
    await Promise.race([open.arrived, done]);
    return { commit: () => (open.open(), done) };
  };
  const draftAndSave = async (ladderId: string, tiers: Parameters<LadderApp['ladders']['save']>[1]['tiers']) => {
    await app.ladders.draft(ladderId);
    return app.ladders.save(ladderId, { tiers });
  };

  north('two evaluations of one subject: the second waits, and sees what the first one saw and wrote', async () => {
    const { ladderId, ownerId } = await pipeline();
    const ada = await apply(ownerId);
    const first = await held(async (tx) => {
      await app.update('applications', ada, { reviewed: true }, tx);
      await app.ladders.evaluate('application', [ada], tx);
    });
    const second = evaluate(ada);
    expect(await isWaiting(second)).toBe(true);
    await first.commit();
    expect(await second).toEqual([]);
    expect(await app.history(ladderId, ada)).toEqual(['1 enter Interview (condition met, owner)']);
  });

  north('an evaluation in flight, then a swap: the swap waits, and moves the subject from where it is by then', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    await draftAndSave(ladderId, [{ id: tiers.Screening, name: 'Screening', conditions: field('reviewed', 'eq', true) }, { name: 'Trial', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    await app.ladders.prepare(ladderId);
    const evaluation = await held(async (tx) => {
      await app.update('applications', ada, { reviewed: true }, tx);
      await app.ladders.evaluate('application', [ada], tx);
    });
    const publish = app.ladders.publish(ladderId);
    expect(await isWaiting(publish)).toBe(true);
    await evaluation.commit();
    await publish;
    expect(await app.history(ladderId, ada)).toEqual(['1 enter Screening (owner)', '2 advance Interview (condition met)', '3 advance Trial (version)']);
  });

  north('a swap in flight, then an evaluation: it waits, and places the subject under the version that is live by then', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    const { versionId } = await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'is_set') }, { id: tiers.Screening, name: 'Screening', conditions: field('reviewed', 'eq', true) }, { id: tiers.Hired, name: 'Hired' }]);
    const swap = gate();
    app.during.goLive = swap.wait;
    const publish = app.ladders.publish(ladderId);
    await swap.arrived;
    await app.update('applications', ada, { city: 'here' });
    const evaluation = evaluate(ada);
    expect(await isWaiting(evaluation)).toBe(true);
    swap.open();
    await publish;
    expect((await evaluation).map((move) => [move.move, move.versionId])).toEqual([['advance', versionId]]);
    expect(await app.standsAt(ladderId, ada)).toBe('Screening');
  });

  north('a reader outside the swap sees everyone where they were, or everyone where they go, and never a mix', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ids = await Promise.all(Array.from({ length: 40 }, () => apply(ownerId)));
    await evaluate(...ids);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    let reading = true;
    const seen = new Set<string>();
    const reader = (async () => {
      while (reading) {
        const rows = await app.run<{ seen: string }>(sql`
          SELECT count(*) || ' at ' || coalesce(string_agg(DISTINCT t.name, ' and '), 'a tier the live version lacks') AS seen
          FROM ladder_memberships m JOIN ladder_versions v ON v.ladder_id = m.ladder_id AND v.live_from IS NOT NULL AND v.live_until IS NULL
          LEFT JOIN ladder_version_tiers t ON t.version_id = v.id AND t.tier_id = m.tier_id WHERE m.ladder_id = ${ladderId}::uuid`);
        for (const row of rows) seen.add(row.seen);
      }
    })();
    app.during.goLive = () => Bun.sleep(150);
    await app.ladders.publish(ladderId);
    await Bun.sleep(50);
    reading = false;
    await reader;
    expect([...seen]).toEqual(['40 at Screening', '40 at Intake']);
  });

  north('publish pressed twice: the second one is told that the version is live, not that somebody took it away', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    await app.ladders.prepare(ladderId);
    const swap = gate();
    app.during.goLive = swap.wait;
    const first = app.ladders.publish(ladderId);
    await swap.arrived;
    const second = app.ladders.publish(ladderId); // it still sees the version waiting, and gets as far as the ladder
    expect(await isWaiting(second)).toBe(true);
    swap.open();
    await first;
    await expect(second).rejects.toThrow('version 2 is live already');
    expect(await app.history(ladderId, ada)).toEqual(['1 enter Screening (owner)', '2 advance Intake (version)']);
  });

  north('a subject moved to another pipeline while an evaluation of it waits: it ends up on the new one', async () => {
    const [from, to] = [await pipeline(), await pipeline()];
    const ada = await apply(from.ownerId);
    await evaluate(ada);
    // Whoever moves her does not evaluate her: the evaluation that was already waiting has to notice.
    const move = await held((tx) => app.update('applications', ada, { pipeline_id: to.ownerId }, tx));
    const evaluation = evaluate(ada);
    expect(await isWaiting(evaluation)).toBe(true);
    await move.commit();
    expect((await evaluation).map(({ ladderId, move }) => [ladderId, move]).sort()).toEqual([[from.ladderId, 'exit'], [to.ladderId, 'enter']].sort());
    expect([await app.standsAt(from.ladderId, ada), await app.standsAt(to.ladderId, ada)]).toEqual([null, 'Screening']);
  });

  north('a retirement held open while a publish starts: the publish waits for it, and then stops', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    await app.ladders.prepare(ladderId);
    const retirement = await held((tx) => app.ladders.retire(ladderId, tx));
    const publish = app.ladders.publish(ladderId);
    expect(await isWaiting(publish)).toBe(true);
    await retirement.commit();
    await expect(publish).rejects.toThrow('or retired the one that was live');
    expect(await app.history(ladderId, ada)).toEqual(['1 enter Screening (owner)', '2 exit Screening (version)']);
  });

  north('a version withdrawn under a running publish, changed and frozen again: the publish stops, and puts nothing live', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ids = await Promise.all(Array.from({ length: 7 }, () => apply(ownerId)));
    await evaluate(...ids);
    const { versionId } = await draftAndSave(ladderId, [{ name: 'Hers', conditions: field('city', 'is_set') }, { id: tiers.Hired, name: 'Hired' }]);
    const middle = gate();
    let pages = 0;
    app.during.subjectsOn = async () => (++pages === 2 ? middle.wait() : undefined);
    const hers = app.ladders.publish(ladderId);
    await middle.arrived;
    await app.ladders.withdraw(ladderId);
    await app.ladders.save(ladderId, { tiers: [{ name: 'His', conditions: field('city', 'is_set') }, { id: tiers.Hired, name: 'Hired' }] });
    expect((await app.ladders.prepare(ladderId)).versionId).toBe(versionId); // the same id and number: only its freeze differs
    let evaluated = 0;
    app.during.evaluate = async () => void evaluated++;
    // One subject was not worked out yet, so that her next page has something to do.
    await app.run(sql`DELETE FROM ladder_next_memberships WHERE ladder_id = ${ladderId}::uuid AND subject_id > ${[...ids].sort()[3] as string}::uuid`);
    middle.open();
    await expect(hers).rejects.toThrow('the ladder changed while this version was being published');
    expect(evaluated).toBe(0); // she stopped at that page, and worked nobody out under his version
    expect(await app.standsAt(ladderId, ids[0] as string)).toBe('Screening');
  });

  north('a crash after the freeze: publishing again carries on from where it stopped', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ids = await Promise.all(Array.from({ length: 7 }, () => apply(ownerId)));
    await evaluate(...ids);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    let pages = 0;
    app.during.evaluate = async () => {
      if (++pages === 2) throw new Error('the process died');
    };
    await expect(app.ladders.publish(ladderId)).rejects.toThrow('the process died');
    expect(await app.standsAt(ladderId, ids[0] as string)).toBe('Screening');
    pages = 10;
    await app.ladders.publish(ladderId);
    expect(pages).toBe(12); // two pages were left, of three
    expect(await app.standsAt(ladderId, ids[6] as string)).toBe('Intake');
  });

  north('a crash after the swap: the version is live, the error names the ladders that are behind, and rebuild puts them right', async () => {
    const shared = await app.owned('independent', 'application', [{ name: 'Cleared', conditions: field('reviewed', 'eq', true) }]);
    const reader = await pipeline([{ name: 'Screening', conditions: asks(shared.tiers.Cleared as string) }, { name: 'Hired' }]);
    const ada = await apply(reader.ownerId, { score: 9 });
    await evaluate(ada);
    await draftAndSave(shared.ladderId, [{ id: shared.tiers.Cleared, name: 'Cleared', conditions: field('score', 'gte', 1) }]);
    app.during.subjectsOn = async (ladderId) => {
      if (ladderId === reader.ladderId) throw new Error('the process died');
    };
    const error = await app.ladders.publish(shared.ladderId).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(LaddersBehindError);
    expect((error as LaddersBehindError).ladderIds).toEqual([reader.ladderId]);
    expect([await app.standsAt(shared.ladderId, ada), await app.standsAt(reader.ladderId, ada)]).toEqual(['Cleared', 'Screening']);
    delete app.during.subjectsOn;
    for (const versionId of [undefined, (error as LaddersBehindError).versionId]) {
      await expect(app.ladders.publish(shared.ladderId, versionId)).rejects.toThrow('rebuild the ladders that read this one');
    }
    await app.ladders.rebuild((error as LaddersBehindError).ladderIds);
    expect(await app.standsAt(reader.ladderId, ada)).toBe('Hired');
    await app.run(sql`DELETE FROM programs WHERE ladder_id = ${shared.ladderId}::uuid`);
  });

  north('rebuild goes on past a ladder that is not there, and says which: one deleted meanwhile, and an id that is no ladder', async () => {
    const [gone, stays] = [await pipeline(), await pipeline()];
    const ada = await apply(stays.ownerId);
    await evaluate(ada);
    await app.update('applications', ada, { reviewed: true }); // and nobody evaluated it
    await app.run(sql`DELETE FROM pipelines WHERE id = ${gone.ownerId}::uuid`);
    await app.ladders.delete([gone.ladderId]);
    const aVersion = stays.versionId; // easily passed by mistake
    expect(await app.ladders.rebuild([gone.ladderId, aVersion, stays.ladderId])).toEqual({ notFound: [gone.ladderId, aVersion] });
    expect(await app.standsAt(stays.ladderId, ada)).toBe('Interview');
    expect(await app.ladders.rebuild([stays.ladderId])).toEqual({ notFound: [] });
  });

  north('a loop frozen in two halves at once: the second half waits for the first, and is refused', async () => {
    const [one, two] = [
      await app.owned('independent', 'application', [{ name: 'One', conditions: field('city', 'is_set') }]),
      await app.owned('independent', 'application', [{ name: 'Two', conditions: field('city', 'is_set') }]),
    ];
    await draftAndSave(one.ladderId, [{ id: one.tiers.One, name: 'One', conditions: asks(two.tiers.Two as string) }]);
    await draftAndSave(two.ladderId, [{ id: two.tiers.Two, name: 'Two', conditions: asks(one.tiers.One as string) }]);
    const frozen = gate();
    app.during.freeze = frozen.wait;
    const first = app.ladders.prepare(one.ladderId);
    await frozen.arrived;
    delete app.during.freeze;
    const second = app.ladders.prepare(two.ladderId);
    expect(await isWaiting(second)).toBe(true);
    frozen.open();
    await first;
    await expect(second).rejects.toThrow('these ladders would read each other in a circle');
    await app.ladders.withdraw(one.ladderId);
    await app.run(sql`DELETE FROM programs WHERE ladder_id IN (${one.ladderId}::uuid, ${two.ladderId}::uuid)`);
  });

  north('a retirement under a running publish: what was worked out before it is gone, so the publish stops', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ids = await Promise.all(Array.from({ length: 8 }, () => apply(ownerId)));
    await evaluate(...ids);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    const middle = gate();
    let pages = 0;
    app.during.subjectsOn = async () => (++pages === 2 ? middle.wait() : undefined);
    const hers = app.ladders.publish(ladderId);
    await middle.arrived;
    await app.ladders.retire(ladderId);
    middle.open();
    await expect(hers).rejects.toThrow('or retired the one that was live');
    await app.ladders.publish(ladderId);
    expect(await Promise.all(ids.map((id) => app.standsAt(ladderId, id)))).toEqual(ids.map(() => 'Intake'));
  });

  north('everyone of a page moves away between the list and the page: the publish carries on', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const elsewhere = await pipeline();
    const ids = await Promise.all(Array.from({ length: 3 }, () => apply(ownerId)));
    await evaluate(...ids);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    let listed = 0;
    app.during.afterSubjectsOn = async () => {
      if (++listed > 1) return;
      for (const id of ids) await app.update('applications', id, { pipeline_id: elsewhere.ownerId });
      await evaluate(...ids);
    };
    await app.ladders.publish(ladderId);
    expect(await app.standsAt(ladderId, ids[0] as string)).toBeNull();
    expect(await app.standsAt(elsewhere.ladderId, ids[0] as string)).toBe('Screening');
  });

  north('a version withdrawn between the last page and the swap: nothing goes live', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const [ada, ...others] = await Promise.all(Array.from({ length: 3 }, () => apply(ownerId))); // one whole page
    await evaluate(ada as string, ...others);
    await draftAndSave(ladderId, [{ name: 'Hers', conditions: field('city', 'is_set') }, { id: tiers.Hired, name: 'Hired' }]);
    // She asks for a second page, which is empty, and swaps. His whole turn is over by the time she gets that answer.
    let pages = 0;
    app.during.subjectsOn = async () => {
      if (++pages !== 2) return;
      await app.ladders.withdraw(ladderId);
      await app.ladders.save(ladderId, { tiers: [{ name: 'His', conditions: field('city', 'is_set') }, { id: tiers.Hired, name: 'Hired' }] });
      await app.ladders.prepare(ladderId);
    };
    await expect(app.ladders.publish(ladderId)).rejects.toThrow('the ladder changed while this version was being published');
    expect(await app.standsAt(ladderId, ada as string)).toBe('Screening');
  });

  north('a subject deleted beside a swap: forgetting it waits, and leaves nothing behind', async () => {
    const { ladderId, ownerId, tiers } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    await draftAndSave(ladderId, [{ name: 'Intake', conditions: field('city', 'eq', 'here') }, { id: tiers.Hired, name: 'Hired' }]);
    const swap = gate();
    app.during.goLive = swap.wait;
    const publish = app.ladders.publish(ladderId);
    await swap.arrived;
    const deletion = app.db.transaction(async (tx) => {
      await app.run(sql`DELETE FROM applications WHERE id = ${ada}::uuid`, tx as unknown as DrizzleTx);
      await app.ladders.forget('application', [ada], tx as unknown as DrizzleTx);
    });
    expect(await isWaiting(deletion)).toBe(true);
    swap.open();
    await Promise.all([publish, deletion]);
    expect(await app.history(ladderId, ada)).toEqual([]);
  });

  north('a pipeline deleted while someone on it is evaluated: the evaluation waits, and goes on without it', async () => {
    const { ladderId, ownerId } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    const deletion = await held(async (tx) => {
      await app.run(sql`DELETE FROM pipelines WHERE id = ${ownerId}::uuid`, tx);
      await app.ladders.delete([ladderId], tx);
    });
    const evaluation = evaluate(ada);
    expect(await isWaiting(evaluation)).toBe(true);
    await deletion.commit();
    expect(await evaluation).toEqual([]);
  });

  north('a page that meets a caller writing subjects out of order is tried again', async () => {
    const { ladderId, ownerId } = await pipeline();
    const ids = (await Promise.all([apply(ownerId), apply(ownerId)])).sort() as [string, string];
    const caller = gate();
    const writing = app.db.transaction(async (tx) => {
      await app.update('applications', ids[1], { reviewed: true }, tx as unknown as DrizzleTx);
      await caller.wait();
      await app.run(sql`SET LOCAL deadlock_timeout = '5s'`, tx as unknown as DrizzleTx); // so it is the page that notices
      await app.update('applications', ids[0], { reviewed: true }, tx as unknown as DrizzleTx);
    });
    await caller.arrived;
    const rebuild = evaluate(...ids); // holds the first, and waits for the second
    expect(await isWaiting(rebuild)).toBe(true);
    caller.open();
    await Promise.all([writing, rebuild]);
    expect(await Promise.all(ids.map((id) => app.standsAt(ladderId, id)))).toEqual(['Interview', 'Interview']);
  });

  north('in a repeatable-read transaction every operation is refused, since it may not see the version that is live', async () => {
    const { ladderId, ownerId } = await pipeline();
    const ada = await apply(ownerId);
    await evaluate(ada);
    await app.ladders.draft(ladderId);
    const work: Record<string, (tx: DrizzleTx) => Promise<unknown>> = {
      create: (tx) => app.ladders.create({ mode: 'sequential', subjectType: 'application' }, tx),
      evaluate: (tx) => app.ladders.evaluate('application', [ada], tx),
      draft: (tx) => app.ladders.draft(ladderId, tx),
      save: (tx) => app.ladders.save(ladderId, { tiers: [] }, tx),
      withdraw: (tx) => app.ladders.withdraw(ladderId, tx),
      retire: (tx) => app.ladders.retire(ladderId, tx),
      forget: (tx) => app.ladders.forget('application', [ada], tx),
      delete: (tx) => app.ladders.delete([ladderId], tx),
      'forget someone its snapshot has no rows of': (tx) => app.ladders.forget('application', [ownerId], tx),
    };
    for (const [name, operation] of Object.entries(work)) {
      const refused = app.db.transaction((tx) => operation(tx as unknown as DrizzleTx), { isolationLevel: 'repeatable read' });
      await expect(refused, name).rejects.toThrow("can't be worked on in a 'repeatable read' transaction");
    }
  });
});
