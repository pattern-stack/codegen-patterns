/**
 * What the actor tripwire (`_actor-tripwire.ts`) wrote about one process, read by the harness that ran it.
 */
import fs from 'node:fs';

/** One kind of statement on an entity's table, and who it ran as. */
export interface ActorLine {
	table: string;
	statement: string;
	inTransaction: boolean;
	who: string;
	/** Whether the process's rule allows it. */
	ok: boolean;
}

export function readActorReport(file: string): ActorLine[] {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter((line) => line !== '')
		.map((line) => JSON.parse(line) as ActorLine);
}

/**
 * Why the process fails, or null. One that touched no entity fails too: it says nothing about its actors, so a check that
 * stopped reaching the database must not read as a pass.
 */
export function actorProblem(what: string, lines: readonly ActorLine[]): string | null {
	if (lines.length === 0) return `${what}: the tripwire saw no statement on an entity's table, so it can't say who the work ran as`;
	const leaks = lines.filter((l) => !l.ok);
	if (leaks.length === 0) return null;
	const said = leaks.map((l) => `  ${l.statement} on ${l.table}${l.inTransaction ? ', in a transaction' : ''}: ran as ${l.who}`);
	return `${what}: work reached the database without the actor it should have. Its way in must call runAs:\n${said.join('\n')}`;
}
