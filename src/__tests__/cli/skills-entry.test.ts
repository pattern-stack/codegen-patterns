/**
 * The entry skill (`consumer-skills/codegen/`) says something about every app shape and every subsystem, and names no
 * file that doesn't ship beside it. A new row in `TARGET_APPS` or `PATTERN_STACK_SUBSYSTEMS` fails here until the skill
 * says something about it.
 */

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { consumerSkillsRoot } from '../../cli/commands/skills.js';
import { PATTERN_STACK_SUBSYSTEMS } from '../../cli/shared/pattern-stack-subsystems.js';
import { TARGET_APPS } from '../../targets/apps.js';

const DIR = path.join(consumerSkillsRoot(), 'codegen');
const read = (name: string) => fs.readFileSync(path.join(DIR, name), 'utf-8');

/** The text under one `## ` heading. */
function section(text: string, heading: string): string {
	const start = text.indexOf(`\n## ${heading}`);
	if (start === -1) throw new Error(`no '## ${heading}' section`);
	const end = text.indexOf('\n## ', start + 1);
	return text.slice(start, end === -1 ? undefined : end);
}

const tableRows = (text: string) => text.split('\n').filter((line) => line.startsWith('|'));
const named = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

describe('the entry skill', () => {
	test('SKILL.md says which file to read for every supported app', () => {
		const rows = tableRows(section(read('SKILL.md'), 'First: which target'));
		const unsaid = TARGET_APPS.filter(
			(app) =>
				!rows.some(
					(row) =>
						row.includes(`wiring: ${app.wiring}`) &&
						// The nest wiring has one HTTP layer, so its row names the wiring alone.
						(app.wiring === 'nest' || row.includes(`http: ${app.http}`)),
				),
		).map((app) => `{ wiring: ${app.wiring}, http: ${app.http} }`);
		expect(unsaid).toEqual([]);
	});

	test('on-hono.md lists every subsystem as installed or refused', () => {
		const rows = tableRows(section(read('on-hono.md'), 'Subsystems'));
		const [installs, refused] = rows[2]!.split('|').slice(1, 3).map((cell) => named(cell!).sort());
		const entries = Object.entries(PATTERN_STACK_SUBSYSTEMS);
		expect(installs).toEqual(entries.filter(([, support]) => !('comesWith' in support)).map(([name]) => name).sort());
		expect(refused).toEqual(entries.filter(([, support]) => 'comesWith' in support).map(([name]) => name).sort());
	});

	test('every file it names is beside it, and every link out is a full address', () => {
		const missing: string[] = [];
		for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.md'))) {
			const text = read(file);
			// `on-hono.md` in backticks, and a markdown link's target that is not an address.
			const inTicks = named(text.replace(/```[\s\S]*?```/g, '')).filter((n) => /^[\w./-]+\.md$/.test(n));
			const links = [...text.matchAll(/\]\((?!https:\/\/|#)([^)\s#]+)[^)]*\)/g)].map((m) => m[1]!);
			for (const name of [...inTicks, ...links]) {
				if (!fs.existsSync(path.join(DIR, name))) missing.push(`${file}: ${name}`);
			}
		}
		expect(missing).toEqual([]);
	});
});
