/**
 * What the actor tripwire (`_actor-tripwire.ts`) wrote about one process, read by the harness that ran it.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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

/** The rules a process's statements are held to (`_actor-tripwire.ts`'s `RULES`). */
export type ActorRule = 'resolved' | 'own-work';

/** Copies the tripwire into the project, where it compiles with the rest and `watched` preloads it. */
export function addTripwire(tmpDir: string): void {
	fs.copyFileSync(path.join(import.meta.dirname, '_actor-tripwire.ts'), path.join(tmpDir, 'src', 'actor-tripwire.ts'));
}

/** Preloads the tripwire into a process of the app's: its flag, its environment, and what it reports to. */
export function watched(tmpDir: string, what: string, rule: ActorRule): { flag: string[]; env: NodeJS.ProcessEnv; report: string } {
	const report = path.join(tmpDir, `actors-${what}.jsonl`);
	fs.rmSync(report, { force: true });
	return { flag: ['--preload', './src/actor-tripwire.ts'], env: { ...process.env, FORCE_COLOR: '0', ACTOR_TRIPWIRE_RULE: rule, ACTOR_TRIPWIRE_REPORT: report }, report };
}

/** Throws when a statement on an entity ran as somebody it should not have, or when none ran at all. */
export function holdActors(what: string, report: string): ActorLine[] {
	const lines = readActorReport(report);
	const problem = actorProblem(what, lines);
	if (problem) throw new Error(problem);
	return lines;
}

/** Throws when a statement on an entity ran at all: for a process whose every request is refused. */
export function holdNoWork(what: string, report: string): void {
	const lines = readActorReport(report);
	if (lines.length === 0) return;
	throw new Error(`${what}: every request is refused, and still this ran:\n${lines.map((l) => `  ${l.statement} on ${l.table} as ${l.who}`).join('\n')}`);
}

/**
 * Runs one of the app's scripts to its end with the tripwire in it, and holds who its work ran as (`hold`). `more` is what its
 * environment has besides. Returns what it printed.
 */
export function runWatched(tmpDir: string, what: string, rule: ActorRule, args: string[], more: NodeJS.ProcessEnv = {}, hold: (what: string, report: string) => void = holdActors): string {
	const { flag, env, report } = watched(tmpDir, what, rule);
	console.log(`$ bun ${[...flag, ...args].join(' ')}`);
	const ran = spawnSync('bun', [...flag, ...args], { cwd: tmpDir, encoding: 'utf8', env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'inherit'] });
	process.stdout.write(ran.stdout);
	// The actors first: work that ran as nobody is why a check then fails, and says so better.
	hold(what, report);
	if (ran.status !== 0) throw new Error(`${what} exited ${ran.status}`);
	return ran.stdout;
}
