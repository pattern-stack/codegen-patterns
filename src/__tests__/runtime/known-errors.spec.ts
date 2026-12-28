/** The errors of the database that `knownErrorAnswer` names beside the constraints: a NUL a request sent (NUM-1). */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { refusalOf } from '../../../runtime/commands';
import { knownErrorAnswer } from '../../../runtime/known-errors';
import { getLoggerFactory, setLoggerFactory } from '../../../runtime/logger';

/** A driver's error as a repository's query throws it, in its cause. */
const refusedBy = (code: string) => Object.assign(new Error('failed query'), { cause: Object.assign(new Error(`postgres ${code}`), { code }) });

describe('a character the database can not keep', () => {
	const warned: string[] = [];
	const before = getLoggerFactory();
	beforeAll(() => setLoggerFactory(() => ({ log: () => {}, warn: (line: string) => warned.push(line), error: () => {}, debug: () => {}, verbose: () => {} })));
	afterAll(() => setLoggerFactory(before));

	it.each(['22021', '22P05'])('%s is a 400 of a bad request, and the log has what Postgres said', (code) => {
		const answer = knownErrorAnswer(refusedBy(code));
		expect(answer).toMatchObject({
			status: 400,
			body: { statusCode: 400, error: 'Bad Request', code: 'invalid_character', message: "A text in the request has a character that can't be saved, such as NUL. Take it out and try again." },
		});
		expect(refusalOf(refusedBy(code))).toMatchObject({ reason: 'bad-request', data: answer!.body });
		expect(warned.join('\n')).toContain(`postgres ${code}`);
	});

	it.each(['22P02', '22003', '22007', '22008'])('%s stays a crash: a fault of the app raises it too', (code) => {
		expect(knownErrorAnswer(refusedBy(code))).toBeNull();
	});
});
