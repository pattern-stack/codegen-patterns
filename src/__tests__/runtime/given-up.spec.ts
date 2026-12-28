/** `runtime/given-up.ts` (RETRY-1): what is run again, how often, and what is said of it. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AppError, ConflictError } from '../../../runtime/errors';
import { GivenUpError, onceMore } from '../../../runtime/given-up';
import { knownErrorAnswer } from '../../../runtime/known-errors';
import { LaddersBehindError } from '../../../runtime/subsystems/ladders/ladders';
import { getLoggerFactory, setLoggerFactory, type LoggerFactory } from '../../../runtime/logger';

let lines: string[] = [];
let before: LoggerFactory;

beforeEach(() => {
	lines = [];
	before = getLoggerFactory();
	const at = (level: string) => (m: unknown) => void lines.push(`${level}: ${String(m)}`);
	setLoggerFactory(() => ({ debug: at('debug'), log: at('log'), warn: at('warn'), error: at('error') }));
});
afterEach(() => setLoggerFactory(before));

/** What Drizzle throws: the driver's error is its cause. */
const refused = (code: string) =>
	new Error('Failed query: update "rights" set "name" = $1', {
		cause: Object.assign(new Error('deadlock detected'), { code, where: 'while updating tuple (0,1) in relation "rights"' }),
	});

/** A write that fails `times` times with `err`, then answers. */
function write(times: number, err: unknown = refused('40P01')) {
	const counted = { runs: 0, run: async () => (++counted.runs <= times ? Promise.reject(err) : 'saved') };
	return counted;
}

const thrownBy = async (run: Promise<unknown>): Promise<unknown> => run.then(() => expect.unreachable(), (err: unknown) => err);

describe('onceMore', () => {
	it.each(['40P01', '40001'])('runs a write given up with %s once more', async (code) => {
		const w = write(1, refused(code));
		expect(await onceMore(undefined, w.run)).toBe('saved');
		expect(w.runs).toBe(2);
	});

	it('says which table, and nothing else Postgres said, as loud as the code costs', async () => {
		await onceMore(undefined, write(1).run);
		await onceMore(undefined, write(1, refused('40001')).run);
		expect(lines).toEqual([
			"warn: a write was in another's way (40P01, rights): trying it again",
			"debug: a write was in another's way (40001, rights): trying it again",
		]);
	});

	it('gives up after two tries, with the driver error as the cause', async () => {
		const w = write(9);
		const err = (await thrownBy(onceMore(undefined, w.run))) as GivenUpError;
		expect(err).toBeInstanceOf(GivenUpError);
		expect([w.runs, err.tries, (err.cause as { code: string }).code]).toEqual([2, 2, '40P01']);
		expect(err.message).toBe('Postgres undid this transaction: try the whole transaction again');
		expect(lines.at(-1)).toBe("warn: a write was in another's way (40P01, rights): given up after 2 tries");
	});

	it('runs as often as it is told', async () => {
		const w = write(9);
		await thrownBy(onceMore(undefined, w.run, 3));
		expect(w.runs).toBe(3);
	});

	it('runs once in a caller\'s transaction, and says it ran no try of its own', async () => {
		const w = write(9);
		const err = (await thrownBy(onceMore({}, w.run))) as GivenUpError;
		expect([w.runs, err.tries]).toEqual([1, 0]);
		expect(lines).toEqual([]);
	});

	it('does not multiply: what was tried is not tried again, around it or inside a transaction', async () => {
		const w = write(9);
		const err = (await thrownBy(onceMore(undefined, () => onceMore(undefined, w.run)))) as GivenUpError;
		expect([w.runs, err.tries]).toEqual([2, 2]);

		const wrapped = write(9, new Error('a caller wrapped it', { cause: err }));
		await thrownBy(onceMore(undefined, wrapped.run));
		expect(wrapped.runs).toBe(1);
	});

	it('runs again what only said it was in a transaction, for whoever opened that', async () => {
		const w = write(1);
		expect(await onceMore(undefined, () => onceMore({}, w.run))).toBe('saved');
		expect(w.runs).toBe(2);
	});

	it('leaves every other error alone', async () => {
		for (const err of [refused('23505'), new Error('boom'), 'text', null]) {
			const w = write(9, err);
			expect(await thrownBy(onceMore(undefined, w.run))).toBe(err);
			expect(w.runs).toBe(1);
		}
	});

	it('leaves an application error its own answer', async () => {
		const own = new ConflictError('mine', { code: 'mine', cause: refused('40P01') });
		expect(own).toBeInstanceOf(AppError);
		const w = write(9, own);
		expect(await thrownBy(onceMore(undefined, w.run))).toBe(own);
		expect(w.runs).toBe(1);
	});
});

describe('the answer (`known-errors.ts`)', () => {
	const answered = (err: unknown) => knownErrorAnswer(err);

	it.each([
		['a driver error of a raw statement', refused('40001')],
		["a write in a caller's transaction", new GivenUpError(0, refused('40P01'))],
		['a write that was tried', new GivenUpError(2, refused('40P01'))],
	])('%s is 409 try_again', (_what, err) => {
		expect(answered(err)).toMatchObject({ key: 'try_again', status: 409, body: { statusCode: 409, error: 'Conflict', code: 'try_again' } });
	});

	it('warns of what nothing tried, and not a second time of what was', () => {
		answered(new GivenUpError(2, refused('40P01')));
		expect(lines).toEqual([]);
		answered(new GivenUpError(0, refused('40P01')));
		expect(lines).toEqual(['warn: a transaction was given up (40P01): its caller is told to send the request again']);
	});

	it('is not given for work that was saved in part: a live version whose readers are behind stays a crash that says so', async () => {
		const behind = new LaddersBehindError('v1', ['l1'], new GivenUpError(3, refused('40P01')));
		expect(answered(behind)).toBeNull();
		expect(answered(new Error('around it', { cause: behind }))).toBeNull();
		const w = write(9, behind);
		expect(await thrownBy(onceMore(undefined, w.run))).toBe(behind);
		expect(w.runs).toBe(1);
	});

	it("leaves an application error of the app's own its answer", () => {
		expect(answered(new ConflictError('mine', { code: 'mine', cause: refused('40P01') }))).toMatchObject({ key: 409, message: 'mine' });
	});
});

describe('who opens a transaction in the base classes', () => {
	// A new write goes through the owner: `changing`, or the helpers of `inheritance.ts`.
	it('is `inheritance.ts`, and the client of a scope', () => {
		const dir = join(import.meta.dir, '../../../runtime/base-classes');
		const opens = readdirSync(dir)
			.filter((file) => /(\bdb|\bclient|\))\.transaction\(/.test(readFileSync(join(dir, file), 'utf8').replace(/^\s*(\*|\/\/).*$/gm, '')))
			.sort();
		expect(opens).toEqual(['inheritance.ts', 'scoped-client.ts']);
	});

	// Each write's own test would need Postgres to give up that very write. This holds the list instead: a call that loses
	// its `Again`, or a new one without, changes a number here.
	it('and which writes run again is a list: `inTransaction` and `inSavepoint` alone run once', () => {
		const calls = (file: string) => {
			const text = readFileSync(join(import.meta.dir, '../../../runtime', file), 'utf8').replace(/^\s*(\*|\/\/|\/\*).*$/gm, '');
			const count: Record<string, number> = {};
			for (const [, name] of text.matchAll(/\b(inTransactionAgain|inSavepointAgain|inTransaction|inSavepoint|onceMore)\(/g)) count[name!] = (count[name!] ?? 0) + 1;
			return count;
		};
		expect({
			repository: calls('base-classes/base-repository.ts'),
			versions: calls('base-classes/versions.ts'),
			customFields: calls('base-classes/custom-fields.ts'),
			integrated: calls('base-classes/integrated-entity-repository.ts'),
			junction: calls('base-classes/junction-integration-repository.ts'),
			workspaces: calls('subsystems/identity/workspace-service.ts'),
		}).toEqual({
			// The two that run once: `transaction()`, which an app may call, and a delete that is inside `changing` already.
			repository: { inTransaction: 2, inSavepointAgain: 2, inTransactionAgain: 1, onceMore: 3 },
			versions: { inTransactionAgain: 1 },
			customFields: { inTransactionAgain: 2 },
			integrated: { inTransactionAgain: 2, onceMore: 1 },
			junction: { inTransactionAgain: 1, onceMore: 1 },
			workspaces: { inTransactionAgain: 2 },
		});
		expect(readFileSync(join(import.meta.dir, '../../../runtime/subsystems/ladders/ladders.ts'), 'utf8')).toContain('onceMore(undefined, inOneOfItsOwn, 3)');
	});
});
