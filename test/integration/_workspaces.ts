/**
 * The rows `feeds-and-rest` reads, and what happens to them: the same ones in every workspace, in each way there is to be out
 * of somebody's sight. An id says whose row it is, what it is and which one, so a failure names rows and not uuids.
 *
 * Every change here is plain SQL, as from outside the app: a feed follows the database, whoever writes.
 */

export const WORKSPACES = {
	north: 'aaaaaaaa-0000-4000-8000-000000000000',
	south: 'bbbbbbbb-0000-4000-8000-000000000000',
	west: 'cccccccc-0000-4000-8000-000000000000',
} as const;
export type Workspace = keyof typeof WORKSPACES;

const PLACES: readonly Workspace[] = ['north', 'south', 'west'];
const KINDS = ['note', 'line', 'mark', 'topic', 'communication', 'memo', 'diary'] as const;
type Kind = (typeof KINDS)[number];
/** Which kind each communication is, by its number. */
const COMMUNICATIONS = ['meeting', 'call', 'visit', 'visit', 'meeting', 'visit', 'call'] as const;

export const idOf = (at: Workspace, kind: Kind, n: number): string => `${PLACES.indexOf(at) + 1}${KINDS.indexOf(kind) + 1}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** `north visit 3`. */
export function nameOf(id: string): string {
	const [, at, kind, n] = /^(\d)(\d)0{6}-0000-4000-8000-(\d{12})$/.exec(id) ?? [];
	if (at === undefined) return id;
	const what = KINDS[Number(kind) - 1]!;
	return `${PLACES[Number(at) - 1]} ${what === 'communication' ? COMMUNICATIONS[Number(n) - 1] : what} ${Number(n)}`;
}

/**
 * What the seed writes in each workspace. Note 3 is deleted; line `n` hangs on note `n`, and mark `n` on line `n`. Of the
 * communications 5, 6 and 7 are deleted; visit 4 is a part of the deleted note, 3 and 6 of note 1. Each is linked to topic 1.
 */
export function seedOf(at: Workspace): string[] {
	const id = (kind: Kind, n: number) => `'${idOf(at, kind, n)}'`;
	const workspace = `'${WORKSPACES[at]}'`;
	const numbers = (to: number) => Array.from({ length: to }, (_, i) => i + 1);
	const deleted = (gone: boolean) => (gone ? 'now()' : 'NULL');
	// Its workspace is in the id it has elsewhere: a note that moves may not bring one that is there already.
	const fromElsewhere = (n: number) => `'${at}-${n}', 'elsewhere', '{"token":"private"}'`;
	const own = { meeting: 'place', call: 'dialled', visit: 'address' } as const;
	return [
		...numbers(3).flatMap((n) => [
			`INSERT INTO app_notes (id, workspace_id, title, external_id, provider, provider_metadata, deleted_at) VALUES (${id('note', n)}, ${workspace}, 'note ${n}', ${fromElsewhere(n)}, ${deleted(n === 3)})`,
			`INSERT INTO app_memos (id, workspace_id, title, external_id, provider, provider_metadata, deleted_at) VALUES (${id('memo', n)}, ${workspace}, 'memo ${n}', ${fromElsewhere(n)}, ${deleted(n === 3)})`,
			`INSERT INTO app_note_lines (id, note_id, workspace_id, text) VALUES (${id('line', n)}, ${id('note', n)}, ${workspace}, 'line ${n}')`,
			`INSERT INTO app_line_marks (id, note_line_id, workspace_id, text) VALUES (${id('mark', n)}, ${id('line', n)}, ${workspace}, 'mark ${n}')`,
		]),
		...numbers(2).map((n) => `INSERT INTO app_topics (id, name, workspace_id) VALUES (${id('topic', n)}, 'topic ${n}', ${workspace})`),
		...COMMUNICATIONS.flatMap((kind, i) => {
			const n = i + 1;
			const [column, note] = kind === 'visit' ? [', note_id', `, ${id('note', n === 4 ? 3 : 1)}`] : ['', ''];
			return [
				`INSERT INTO app_communications (id, workspace_id, kind, subject, deleted_at) VALUES (${id('communication', n)}, ${workspace}, '${kind}', '${kind} ${n}', ${deleted(n >= 5)})`,
				`INSERT INTO app_${kind}s (id, workspace_id, ${own[kind]}${column}) VALUES (${id('communication', n)}, ${workspace}, 'of ${n}'${note})`,
				`INSERT INTO app_communication_topics (communication_id, topic_id) VALUES (${id('communication', n)}, ${id('topic', 1)})`,
			];
		}),
		...([[1, 1], [2, 2], [3, 1]] as const).map(([note, topic]) => `INSERT INTO app_note_topics (note_id, topic_id) VALUES (${id('note', note)}, ${id('topic', topic)})`),
	];
}
/** Links that join two workspaces, which no key prevents: nobody reads both ends. */
export const LINKS_ACROSS = ([['north', 'south'], ['south', 'north']] as const).flatMap(([one, other]) => [
	`INSERT INTO app_note_topics (note_id, topic_id) VALUES ('${idOf(one, 'note', 1)}', '${idOf(other, 'topic', 1)}')`,
	`INSERT INTO app_communication_topics (communication_id, topic_id) VALUES ('${idOf(one, 'communication', 1)}', '${idOf(other, 'topic', 1)}')`,
]);

// ---- What happens. Each is one statement: the keys that hold a part to its owner's workspace are checked when all of it is done.

/** Deleted, or brought back when it was. */
export const hide = (table: 'notes' | 'memos' | 'communications', id: string): string =>
	`UPDATE app_${table} SET deleted_at = CASE WHEN deleted_at IS NULL THEN now() END WHERE id = '${id}'`;

const OTHER = `CASE workspace_id WHEN '${WORKSPACES.north}'::uuid THEN '${WORKSPACES.south}'::uuid ELSE '${WORKSPACES.north}'::uuid END`;
/** A note with all that hangs on it, given to the other of north and south. */
export const giveNoteAway = (note: string): string =>
	`WITH marks AS (UPDATE app_line_marks SET workspace_id = ${OTHER} WHERE note_line_id IN (SELECT id FROM app_note_lines WHERE note_id = '${note}')),
		lines AS (UPDATE app_note_lines SET workspace_id = ${OTHER} WHERE note_id = '${note}'),
		bases AS (UPDATE app_communications SET workspace_id = ${OTHER} WHERE id IN (SELECT id FROM app_visits WHERE note_id = '${note}')),
		visits AS (UPDATE app_visits SET workspace_id = ${OTHER} WHERE note_id = '${note}')
	UPDATE app_notes SET workspace_id = ${OTHER} WHERE id = '${note}'`;
export const giveTopicAway = (topic: string): string => `UPDATE app_topics SET workspace_id = ${OTHER} WHERE id = '${topic}'`;
export const giveCallAway = (call: string): string =>
	`WITH calls AS (UPDATE app_calls SET workspace_id = ${OTHER} WHERE id = '${call}') UPDATE app_communications SET workspace_id = ${OTHER} WHERE id = '${call}'`;

/** To another owner, and to that one's workspace. */
export const moveLine = (line: string, note: string): string =>
	`WITH owner AS (SELECT id, workspace_id FROM app_notes WHERE id = '${note}'),
		marks AS (UPDATE app_line_marks SET workspace_id = owner.workspace_id FROM owner WHERE note_line_id = '${line}')
	UPDATE app_note_lines SET note_id = owner.id, workspace_id = owner.workspace_id FROM owner WHERE app_note_lines.id = '${line}'`;
export const moveMark = (mark: string, line: string): string =>
	`UPDATE app_line_marks SET note_line_id = owner.id, workspace_id = owner.workspace_id FROM app_note_lines AS owner WHERE owner.id = '${line}' AND app_line_marks.id = '${mark}'`;
export const moveVisit = (visit: string, note: string): string =>
	`WITH owner AS (SELECT id, workspace_id FROM app_notes WHERE id = '${note}'),
		bases AS (UPDATE app_communications SET workspace_id = owner.workspace_id FROM owner WHERE app_communications.id = '${visit}')
	UPDATE app_visits SET note_id = owner.id, workspace_id = owner.workspace_id FROM owner WHERE app_visits.id = '${visit}'`;

/** Cut, or made when there is none. */
export const link = (one: 'note' | 'communication', id: string, topic: string): string =>
	`WITH cut AS (DELETE FROM app_${one}_topics WHERE ${one}_id = '${id}' AND topic_id = '${topic}' RETURNING topic_id)
	INSERT INTO app_${one}_topics (${one}_id, topic_id) SELECT '${id}'::uuid, '${topic}'::uuid WHERE NOT EXISTS (SELECT 1 FROM cut)`;
/** Deleted for good, or written anew on this line when it was. */
export const writeMark = (mark: string, line: string): string =>
	`WITH gone AS (DELETE FROM app_line_marks WHERE id = '${mark}' RETURNING id)
	INSERT INTO app_line_marks (id, note_line_id, workspace_id, text) SELECT '${mark}'::uuid, id, workspace_id, 'anew' FROM app_note_lines WHERE id = '${line}' AND NOT EXISTS (SELECT 1 FROM gone)`;
export function reword(what: 'notes.title' | 'visits.address' | 'communications.subject', id: string, text: string): string {
	const [table, column] = what.split('.');
	return `UPDATE app_${table} SET ${column} = '${text}' WHERE id = '${id}'`;
}

/** Whole numbers from 0 up to `below`, the same ones every time for one seed (mulberry32). */
export function numbersFrom(seed: number): (below: number) => number {
	let state = seed >>> 0;
	return (below) => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * below);
	};
}

/** Some change to a row of north or south, wherever the changes before it have put that row. */
export function anyChange(pick: (below: number) => number): string {
	const one = <T>(of: readonly T[]): T => of[pick(of.length)]!;
	const row = (kind: Kind, ...numbers: number[]) => idOf(one(['north', 'south'] as const), kind, one(numbers));
	const note = () => row('note', 1, 2, 3);
	const line = () => row('line', 1, 2, 3);
	const mark = () => row('mark', 1, 2, 3);
	const topic = () => row('topic', 1, 2);
	const visit = () => row('communication', 3, 4, 6);
	const communication = () => row('communication', 1, 2, 3, 4, 5, 6, 7);
	return one<() => string>([
		() => hide('notes', note()),
		() => hide('memos', row('memo', 1, 2, 3)),
		() => hide('communications', communication()),
		() => giveNoteAway(note()),
		() => giveTopicAway(topic()),
		() => giveCallAway(row('communication', 2, 7)),
		() => moveLine(line(), note()),
		() => moveMark(mark(), line()),
		() => moveVisit(visit(), note()),
		() => link('note', note(), topic()),
		() => link('communication', communication(), topic()),
		() => writeMark(mark(), line()),
		() => reword('notes.title', note(), `title ${pick(1_000)}`),
		() => reword('visits.address', visit(), `address ${pick(1_000)}`),
		() => reword('communications.subject', communication(), `subject ${pick(1_000)}`),
	])();
}
