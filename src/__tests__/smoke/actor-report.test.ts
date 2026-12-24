/**
 * How the pattern-stack smoke reads what the actor tripwire wrote (`test/smoke/_actor-report.ts`, ACCESS-2b-1). That the
 * tripwire itself sees a missing actor is the smoke's own self-test, on Postgres.
 */
import { describe, expect, it } from 'bun:test';

import { actorProblem, type ActorLine } from '../../../test/smoke/_actor-report';

const line = (over: Partial<ActorLine> = {}): ActorLine => ({ table: 'invoices', statement: 'select', inTransaction: false, who: 'the app itself', ok: true, ...over });

describe('actorProblem', () => {
	it('none, when every statement ran as who it should', () => {
		expect(actorProblem('bridge', [line(), line({ statement: 'insert', inTransaction: true })])).toBeNull();
	});

	it('names each statement that did not, and only those', () => {
		const problem = actorProblem('bridge', [line(), line({ who: 'nobody', ok: false }), line({ table: 'people', statement: 'insert', inTransaction: true, who: 'nobody', ok: false })]);
		expect(problem).toContain('bridge: work reached the database without the actor it should have');
		expect(problem!.split('\n').slice(1)).toEqual(['  select on invoices: ran as nobody', '  insert on people, in a transaction: ran as nobody']);
	});

	it('a process that touched no entity is a problem, not a pass', () => {
		expect(actorProblem('bridge', [])).toContain("the tripwire saw no statement on an entity's table");
	});
});
