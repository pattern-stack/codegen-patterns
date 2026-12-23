/**
 * Every sequence ADR-050 tells, by its name, on an app in memory. What an evaluation did reads as sentences.
 */
import { describe, expect, it } from 'bun:test';

import { AnApp, allOf, fact, noneOf, tier } from './an-app';

/** A hiring pipeline: each stage's gate is one fact, and the last stage has none. */
const HIRING = { Screening: 'cv', Interview: 'interview', Offer: 'offer', Hired: null };
const hiring = () => new AnApp({ hiring: { mode: 'sequential', version: HIRING } }, { ada: {} });

describe('in sequential mode a passed gate stays passed', () => {
  it('one run through a pipeline', async () => {
    const app = hiring();
    const step = async (facts: Parameters<AnApp['say']>[1]) => ({
      moves: await app.say('ada', facts).evaluate(),
      standsAt: app.standsAt('hiring', 'ada'),
      passed: app.passed('hiring', 'ada'),
    });
    expect(await step({})).toEqual({ moves: ['ada, hiring: enter Screening'], standsAt: 'Screening', passed: [] });
    expect(await step({ cv: 'met' })).toEqual({
      moves: ['ada, hiring: advance Screening → Interview, because cv is met'],
      standsAt: 'Interview',
      passed: ['Screening'],
    });
    expect(await step({ cv: 'unmet' })).toEqual({ moves: [], standsAt: 'Interview', passed: ['Screening'] });
    expect(await step({ interview: 'met', offer: 'met' })).toEqual({
      moves: ['ada, hiring: advance Interview → Hired, because interview is met and offer is met'],
      standsAt: 'Hired',
      passed: ['Screening', 'Interview', 'Offer'],
    });
    expect(await step({ interview: 'refuted' })).toEqual({
      moves: ['ada, hiring: regress Hired → Interview, because interview is refuted'],
      standsAt: 'Interview',
      passed: ['Screening', 'Offer'],
    });
    expect(await step({ cv: 'refuted' })).toEqual({
      moves: ['ada, hiring: regress Interview → Screening, because cv is refuted'],
      standsAt: 'Screening',
      passed: ['Offer'],
    });
    expect(await step({ cv: 'met', interview: 'met', offer: 'unmet' })).toEqual({
      moves: ['ada, hiring: advance Screening → Hired, because cv is met and interview is met'],
      standsAt: 'Hired',
      passed: ['Screening', 'Interview', 'Offer'],
    });
  });

  it('a gate met in March does not close because the evidence aged out in June; it closes when it is refuted', async () => {
    const app = hiring().say('ada', { cv: 'met' });
    await app.evaluate(); // March
    expect(await app.say('ada', { cv: 'unmet' }).evaluate()).toEqual([]); // June
    expect(await app.say('ada', { cv: 'refuted' }).evaluate()).toEqual(['ada, hiring: regress Interview → Screening, because cv is refuted']);
  });

  it('only the refuted gate re-opens: the subject returns to where it was once that one is met again', async () => {
    const app = hiring().say('ada', { cv: 'met', interview: 'met' });
    await app.evaluate();
    await app.say('ada', { cv: 'refuted', interview: 'unmet' }).evaluate();
    expect(app.standsAt('hiring', 'ada')).toBe('Screening');
    expect(await app.say('ada', { cv: 'met' }).evaluate()).toEqual(['ada, hiring: advance Screening → Offer, because cv is met']);
  });

  it('two gates refuted at once: back to the lower one, and stopped by the higher one on the way up', async () => {
    const app = hiring().say('ada', { cv: 'met', interview: 'met', offer: 'met' });
    await app.evaluate();
    expect(await app.say('ada', { cv: 'refuted', interview: 'refuted' }).evaluate()).toEqual([
      'ada, hiring: regress Hired → Screening, because cv is refuted',
    ]);
    expect(await app.say('ada', { cv: 'met' }).evaluate()).toEqual(['ada, hiring: advance Screening → Interview, because cv is met']);
    expect(app.passed('hiring', 'ada')).toEqual(['Screening', 'Offer']);
  });

  it('two gates refuted at once, and the higher refusal aged out by the way back: nobody moved to it, so it is still passed', async () => {
    const app = hiring().say('ada', { cv: 'met', interview: 'met', offer: 'met' });
    await app.evaluate();
    await app.say('ada', { cv: 'refuted', interview: 'refuted' }).evaluate();
    expect(await app.say('ada', { cv: 'met', interview: 'unmet' }).evaluate()).toEqual(['ada, hiring: advance Screening → Hired, because cv is met']);
  });

  it('a gate that was met while the subject stood lower was not passed', async () => {
    const app = hiring().say('ada', { interview: 'met' });
    await app.evaluate();
    await app.say('ada', { interview: 'unmet', cv: 'met' }).evaluate();
    expect(app.standsAt('hiring', 'ada')).toBe('Interview');
  });
});

describe('when a new version changes the tiers', () => {
  const atOffer = async () => {
    const app = hiring().say('ada', { cv: 'met', interview: 'met' });
    await app.evaluate();
    return app.say('ada', { cv: 'unmet', interview: 'unmet' });
  };

  it('inserted below a subject: passed, and nobody moves', async () => {
    const app = await atOffer();
    expect(await app.publish('hiring', { Screening: 'cv', Call: 'call', Interview: 'interview', Offer: 'offer', Hired: null })).toEqual([]);
    expect(app.passed('hiring', 'ada')).toEqual(['Screening', 'Call', 'Interview']);
  });
  it('inserted below a subject and already refuted: it stops there', async () => {
    const app = (await atOffer()).say('ada', { call: 'refuted' });
    expect(await app.publish('hiring', { Screening: 'cv', Call: 'call', Interview: 'interview', Offer: 'offer', Hired: null })).toEqual([
      'ada, hiring: regress Offer → Call, because of the version',
    ]);
    expect(app.passed('hiring', 'ada')).toEqual(['Screening', 'Interview']);
  });
  it('removed under a subject: it is placed again from just above the highest remaining tier', async () => {
    const app = await atOffer();
    expect(await app.publish('hiring', { Screening: 'cv', Interview: 'interview', Contract: 'contract', Hired: null })).toEqual([
      'ada, hiring: advance Offer → Contract, because of the version',
    ]);
    expect(await app.say('ada', { contract: 'met' }).evaluate()).toEqual(['ada, hiring: advance Contract → Hired, because contract is met']);
  });
  it('reordered: the word is by the ranks of the version it happened under', async () => {
    const app = await atOffer();
    expect(await app.publish('hiring', { Offer: 'offer', Interview: 'interview', Screening: 'cv', Hired: null })).toEqual([]);
    expect(await app.say('ada', { offer: 'met' }).evaluate()).toEqual(['ada, hiring: advance Offer → Hired, because offer is met']);
    expect(await app.say('ada', { cv: 'refuted' }).evaluate()).toEqual(['ada, hiring: regress Hired → Screening, because cv is refuted']);
  });
  it('the conditions of a tier change, not the tier: what was passed stays passed', async () => {
    const app = await atOffer();
    expect(await app.publish('hiring', { ...HIRING, Screening: 'portfolio' })).toEqual([]);
    expect(await app.say('ada', { portfolio: 'refuted' }).evaluate()).toEqual(['ada, hiring: regress Offer → Screening, because portfolio is refuted']);
  });
  it('a subject that moves while a version waits is worked out from where it is now', async () => {
    const app = hiring();
    const next = { Screening: 'cv', Offer: 'offer', Hired: null };
    await app.evaluate();
    expect(await app.workOut('hiring', next)).toEqual({ ada: 'Screening' });
    await app.say('ada', { cv: 'met' }).evaluate();
    await app.say('ada', { cv: 'unmet' }).evaluate();
    expect(app.standsAt('hiring', 'ada')).toBe('Interview');
    expect(await app.workOut('hiring', next)).toEqual({ ada: 'Offer' });
  });
});

describe('retired, and published again', () => {
  it('everyone leaves, and a later version starts them afresh: passed gates do not carry over', async () => {
    const app = hiring().say('ada', { cv: 'met', interview: 'met' });
    await app.evaluate();
    expect(app.retire('hiring')).toEqual(['ada, hiring: exit Offer, because of the version']);
    expect(await app.evaluate()).toEqual([]); // nothing in force
    app.say('ada', { cv: 'unmet' });
    expect(await app.publish('hiring', HIRING)).toEqual(['ada, hiring: enter Screening, because of the version']);
    expect(app.passed('hiring', 'ada')).toEqual([]);
    expect(app.eventsOf('hiring', 'ada').map(({ number, move }) => `${number} ${move}`)).toEqual(['1 enter', '2 exit', '3 enter']);
  });
  it('a condition about a tier of a retired ladder reads unmet: a gate that was passed stays passed', async () => {
    const app = new AnApp(
      {
        hiring: { mode: 'sequential', version: { Screening: tier('Cleared'), Offer: 'offer', Hired: null } },
        clearance: { mode: 'independent', version: { Cleared: 'papers' } },
      },
      { ada: {}, bo: {} },
    ).say('ada', { papers: 'met' });
    await app.evaluate();
    app.retire('clearance');
    expect(await app.say('bo', { papers: 'met' }).evaluate()).toEqual([]);
    expect([app.standsAt('hiring', 'ada'), app.standsAt('hiring', 'bo')]).toEqual(['Offer', 'Screening']);
  });
});

describe('independent: a loyalty program', () => {
  const program = () => new AnApp({ loyalty: { mode: 'independent', version: { Bronze: 'joined', Silver: 'spent 100', Gold: 'spent 1000' } } }, { ada: {} });

  it('the highest tier whose conditions are met, in, up, down and out, each with why', async () => {
    const app = program();
    expect(await app.evaluate()).toEqual([]); // on no tier, and no event
    expect(await app.say('ada', { joined: 'met' }).evaluate()).toEqual(['ada, loyalty: enter Bronze, because joined is met']);
    expect(await app.say('ada', { 'spent 100': 'met', 'spent 1000': 'met' }).evaluate()).toEqual(['ada, loyalty: advance Bronze → Gold, because spent 1000 is met']);
    // Not remembered, unlike a passed gate: Gold's evidence only aged out.
    expect(await app.say('ada', { 'spent 1000': 'unmet' }).evaluate()).toEqual(['ada, loyalty: regress Gold → Silver, because spent 1000 is unmet']);
    expect(await app.say('ada', { joined: 'refuted', 'spent 100': 'unmet' }).evaluate()).toEqual([
      'ada, loyalty: exit Silver, because joined is refuted and spent 100 is unmet',
    ]);
  });
  it('a first tier with no conditions takes everyone', async () => {
    const app = new AnApp({ loyalty: { mode: 'independent', version: { Everyone: null, Gold: 'spent 1000' } } }, { ada: {} });
    expect(await app.evaluate()).toEqual(['ada, loyalty: enter Everyone']);
  });
});

describe('a gate used in two pipelines has one home', () => {
  /** Clearance is a ladder of one tier. Both pipelines ask whether its conditions hold. */
  const shared = () =>
    new AnApp(
      {
        north: { mode: 'sequential', version: { 'N Screening': tier('Cleared'), 'N Hired': null } },
        south: { mode: 'sequential', version: { 'S Screening': tier('Cleared'), 'S Interview': 'interview', 'S Hired': null } },
        clearance: { mode: 'independent', version: { Cleared: allOf(fact('papers'), noneOf(fact('expired'))) } },
      },
      { ada: {} },
    );
  const CLEARED = { papers: 'met', expired: 'refuted' } as const;

  it('met once, it opens in both, in the same evaluation', async () => {
    expect(await shared().say('ada', CLEARED).evaluate()).toEqual([
      'ada, clearance: enter Cleared, because papers is met and expired is refuted',
      'ada, north: enter N Hired, because Cleared conditions_hold is met',
      'ada, south: enter S Interview, because Cleared conditions_hold is met',
    ]);
  });
  it('a refusal passes through and closes it in both', async () => {
    const app = shared().say('ada', CLEARED);
    await app.evaluate();
    expect(await app.say('ada', { expired: 'met' }).evaluate()).toEqual([
      'ada, clearance: exit Cleared, because expired is met',
      'ada, north: regress N Hired → N Screening, because Cleared conditions_hold is refuted',
      'ada, south: regress S Interview → S Screening, because Cleared conditions_hold is refuted',
    ]);
  });
  it('evidence that merely aged out closes it in neither, though nobody stands on the shared tier any more', async () => {
    const app = shared().say('ada', CLEARED);
    await app.evaluate();
    expect(await app.say('ada', { papers: 'unmet' }).evaluate()).toEqual(['ada, clearance: exit Cleared, because papers is unmet']);
  });
  it('the remembering stays with each pipeline: one passed it in March, one first asks in July', async () => {
    const app = new AnApp(
      {
        north: { mode: 'sequential', version: { 'N Screening': tier('Cleared'), 'N Hired': null } },
        south: { mode: 'sequential', version: { 'S Intake': 'intake', 'S Screening': tier('Cleared'), 'S Hired': null } },
        clearance: { mode: 'independent', version: { Cleared: 'papers' } },
      },
      { ada: {} },
    ).say('ada', { papers: 'met' });
    await app.evaluate(); // March
    await app.say('ada', { papers: 'unmet', intake: 'met' }).evaluate(); // July
    expect(app.standsAt('north', 'ada')).toBe('N Hired');
    expect(app.standsAt('south', 'ada')).toBe('S Screening');
  });
  it('the cause names the tier it read as the version in force had it', async () => {
    const app = shared().say('ada', CLEARED);
    await app.evaluate();
    expect(app.eventsOf('north', 'ada')[0]?.causes).toEqual([
      { because: 'condition', conditionId: 'Cleared conditions_hold', reading: 'met', source: { type: 'ladder_version_tier', id: 'clearance v1 Cleared' } },
    ]);
  });
  it('one read for each kind and round, however many ladders ask', async () => {
    const app = shared();
    await app.evaluate();
    expect(app.reads).toEqual([
      { kind: 'fact', conditions: 2, subjects: 1 }, // the shared gate
      { kind: 'fact', conditions: 1, subjects: 1 }, // the pipelines that read it
    ]);
  });
});

describe('does it stand at that tier or above?', () => {
  const app = (mode: 'independent' | 'sequential') =>
    new AnApp(
      {
        perks: { mode: 'independent', version: { Lounge: tier('B', 'stands_there_or_above') } },
        steps: { mode, version: { A: 'a', B: 'b', C: mode === 'sequential' ? null : 'c' } },
      },
      { ada: {} },
    );

  it('sequential: it does once it got there, and still does when the evidence ages out', async () => {
    const steps = app('sequential').say('ada', { a: 'met' });
    await steps.evaluate();
    expect(steps.standsAt('perks', 'ada')).toBe('Lounge');
    await steps.say('ada', { a: 'unmet' }).evaluate();
    expect(steps.standsAt('perks', 'ada')).toBe('Lounge');
    expect(await steps.say('ada', { a: 'refuted' }).evaluate()).toEqual([
      'ada, steps: regress B → A, because a is refuted',
      'ada, perks: exit Lounge, because B stands_there_or_above is refuted',
    ]);
  });
  it('independent: any tier from there up will do', async () => {
    const steps = app('independent').say('ada', { c: 'met' });
    await steps.evaluate();
    expect(steps.standsAt('perks', 'ada')).toBe('Lounge');
  });
});

describe('whose subjects a ladder takes', () => {
  const PIPELINE = { Screening: 'cv', Interview: 'interview', Hired: null };
  const prefixed = (prefix: string) => Object.fromEntries(Object.entries(PIPELINE).map(([name, gate]) => [`${prefix} ${name}`, gate]));
  const twoPipelines = (pipelines: Record<string, string | null> = { ada: 'north', bo: 'south' }) =>
    new AnApp(
      {
        north: { mode: 'sequential', through: { reference: 'pipeline', owner: 'north' }, version: prefixed('N') },
        south: { mode: 'sequential', through: { reference: 'pipeline', owner: 'south' }, version: prefixed('S') },
      },
      Object.fromEntries(Object.entries(pipelines).map(([id, pipeline]) => [id, { pipeline }])),
    );

  it('two pipelines with one subject each: each stands on its own and on no other', async () => {
    const app = twoPipelines().say('ada', { cv: 'met' });
    expect(await app.evaluate()).toEqual([
      'ada, north: enter N Interview, because of its owner and cv is met',
      'bo, south: enter S Screening, because of its owner',
    ]);
    expect([app.standsAt('south', 'ada'), app.standsAt('north', 'bo')]).toEqual([null, null]);
  });
  it('a subject moved between them leaves one and enters the other in one evaluation, both because of its owner', async () => {
    const app = twoPipelines().say('ada', { cv: 'met' });
    await app.evaluate();
    expect(await app.say('ada', { cv: 'unmet' }).refer('ada', 'pipeline', 'south').evaluate()).toEqual([
      'ada, north: exit N Interview, because of its owner',
      'ada, south: enter S Screening, because of its owner',
    ]);
  });
  it('coming back later starts afresh', async () => {
    const app = twoPipelines().say('ada', { cv: 'met' });
    await app.evaluate();
    await app.refer('ada', 'pipeline', 'south').evaluate();
    await app.say('ada', { cv: 'unmet' }).refer('ada', 'pipeline', 'north').evaluate();
    expect(app.standsAt('north', 'ada')).toBe('N Screening');
    expect(app.eventsOf('north', 'ada').map(({ number, move }) => `${number} ${move}`)).toEqual(['1 enter', '2 exit', '3 enter']);
  });
  it('an empty reference: on none of them', async () => {
    const app = twoPipelines({ ada: null });
    expect(await app.evaluate()).toEqual([]);
    await app.refer('ada', 'pipeline', 'north').evaluate();
    expect(await app.refer('ada', 'pipeline', null).evaluate()).toEqual(['ada, north: exit N Screening, because of its owner']);
  });
  it('in independent mode, qualifying again is because of the conditions, and moving over is because of the owner too', async () => {
    const app = new AnApp(
      Object.fromEntries(
        ['north', 'south'].map((owner) => [owner, { mode: 'independent', through: { reference: 'club', owner }, version: { [`${owner} Gold`]: 'points' } } as const]),
      ),
      { ada: { club: 'north' } },
    ).say('ada', { points: 'met' });
    expect(await app.evaluate()).toEqual(['ada, north: enter north Gold, because points is met']);
    await app.say('ada', { points: 'refuted' }).evaluate();
    expect(await app.say('ada', { points: 'met' }).evaluate()).toEqual(['ada, north: enter north Gold, because points is met']);
    expect(await app.refer('ada', 'club', 'south').evaluate()).toEqual([
      'ada, north: exit north Gold, because of its owner',
      'ada, south: enter south Gold, because of its owner and points is met',
    ]);
  });
  it('another ladder can ask about a subject that is not on this one: its conditions still read, but it does not stand there', async () => {
    const asks = (question: 'conditions_hold' | 'stands_there_or_above') =>
      new AnApp(
        {
          badges: { mode: 'independent', version: { Badge: tier('N Screening', question) } },
          north: { mode: 'sequential', through: { reference: 'pipeline', owner: 'north' }, version: prefixed('N') },
        },
        { ada: { pipeline: null } },
      ).say('ada', { cv: 'met' });
    expect(await asks('conditions_hold').evaluate()).toEqual(['ada, badges: enter Badge, because N Screening conditions_hold is met']);
    expect(await asks('stands_there_or_above').evaluate()).toEqual([]);
  });
});
