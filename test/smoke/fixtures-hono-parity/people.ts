/**
 * Names on rows (PEOPLE-1) over both apps: an `expense` names who paid and who approved, to whoever shares the household.
 * Each answer is stated here, since two apps that both name everybody, or nobody, agree. Ann and Cy share Ann's household,
 * Bob has his own, and Cy leaves.
 */
import type { Answer } from '../_parity-diff';
import { answers, idOf, type AppDatabase, type Resident, type Send } from './requests';

const CY = '33333333-0000-4000-8000-0000000000c3';
const NOBODY = '00000000-0000-4000-8000-000000000000';

export async function namesOnRows(send: Send, db: AppDatabase, ann: Resident & { household: string }, bob: Resident & { household: string }): Promise<void> {
	const fail = (what: string, got: unknown): never => {
		throw new Error(`people: ${what}: ${JSON.stringify(got)}`);
	};
	const same = (what: string, got: unknown, expected: unknown): void => {
		if (JSON.stringify(got) !== JSON.stringify(expected)) fail(`${what}, not ${JSON.stringify(expected)}`, got);
	};
	const stated = async (status: number, ...request: Parameters<Send>): Promise<Answer> => {
		const answer = await send(...request);
		answers(status, answer, request[0]);
		return answer;
	};

	for (const [id, name] of [[ann.user, 'Ann'], [bob.user, 'Bob'], [CY, 'Cy']]) await db.sql(`INSERT INTO people (id, display_name) VALUES ('${id}', '${name}')`);
	for (const [household, person] of [[ann.household, ann.user], [ann.household, CY], [bob.household, bob.user]]) {
		await db.sql(`INSERT INTO residents (household_id, person_id) VALUES ('${household}', '${person}')`);
	}
	const Ann = { id: ann.user, displayName: 'Ann' };
	const Cy = { id: CY, displayName: 'Cy' };

	const expense = (title: string, paidById: string, approvedById?: string) => ({ json: { title, paidById, ...(approvedById === undefined ? {} : { approvedById }) } });
	const id = idOf(await stated(201, 'an expense Cy paid and Ann approved', 'POST', '/expenses', expense('milk', CY, ann.user), ann), 'an expense');

	type Row = { id: string; paidById: string; paidBy: unknown; approvedById: string | null; approvedBy: unknown };
	const reads = async (when: string, paidBy: unknown) => {
		const one = (await stated(200, `the expense, ${when}`, 'GET', `/expenses/${id}`, undefined, ann)).body as Row;
		const listed = ((await stated(200, `the expenses, ${when}`, 'GET', '/expenses', undefined, ann)).body as { items: Row[] }).items;
		for (const [how, row] of [['read alone', one], ['listed', listed.find((r) => r.id === id)!]] as const) {
			same(`${when}, ${how}`, [row.paidById, row.paidBy, row.approvedById, row.approvedBy], [CY, paidBy, ann.user, Ann]);
		}
	};
	await reads('while Cy is there', Cy);

	/** Naming this person, on either key, by a create or a change: each refusal, as sent. */
	const attempts = async (who: string, userId: string): Promise<string> => {
		const said: unknown[] = [];
		for (const [how, method, path, body] of [
			['pays', 'POST', '/expenses', expense('x', userId)],
			['approves', 'POST', '/expenses', expense('x', ann.user, userId)],
			['is made the approver', 'PATCH', `/expenses/${id}`, { json: { approvedById: userId } }],
		] as const) {
			const answer = await stated(422, `${who} ${how}`, method, path, body, ann);
			said.push(answer.body);
		}
		return JSON.stringify(said);
	};
	const stranger = await attempts('Bob, of another household,', bob.user);
	if (!stranger.includes('foreign_key_violation')) fail('the refusal says what it is', stranger);
	same('an id of nobody is refused as Bob is', await attempts('nobody', NOBODY), stranger);

	await db.sql(`DELETE FROM residents WHERE person_id = '${CY}'`);
	await reads('after Cy left', null);
	same('who left is refused as Bob is', await attempts('Cy, who left,', CY), stranger);
	await stated(200, 'the row is sent back with Cy still on it', 'PATCH', `/expenses/${id}`, { json: { title: 'oat milk', paidById: CY, approvedById: ann.user } }, ann);
	await reads('after it was sent back', null);
	await db.recorded('events: the expense and its one change', ['expense.created', 'expense.field_changed', 'expense.updated']);
}
