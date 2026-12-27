/**
 * What `validateLinks` finds reaches the author through both commands that read the set (PART-3): `entity validate`, and
 * `entity new`, which goes on after a warning. No entity that generated before is refused for what it links; an end whose
 * scope can't be read, which never generated, is a sentence and not a stack.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const roots: string[] = [];
afterAll(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const ends = {
	company: 'entity: { name: company, plural: companies }\ntenant_scoped: true\nfields: {}\n',
	memo: 'entity: { name: memo, plural: memos }\nbehaviors: [user_tracking]\nfields: {}\n',
	topic: 'entity: { name: topic, plural: topics }\nfields: {}\n',
	user: 'entity: { name: user, plural: users }\nfields: {}\n',
};
const link = (a: string, b: string, extra = '') =>
	`entity: { name: ${a}_${b}, plural: ${a}_${b}s }\n${extra}fields: {}\nrelationships:\n` +
	`  ${a}: { type: belongs_to, target: ${a}, foreign_key: ${a}_id }\n  ${b}: { type: belongs_to, target: ${b}, foreign_key: ${b}_id }\n` +
	`unique_indexes:\n  - { fields: [${a}_id, ${b}_id], natural_key: true }\n`;

function project(entities: Record<string, string>): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-warnings-'));
	roots.push(root);
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'paths:\n  entities: entities\n');
	for (const [name, text] of Object.entries({ ...ends, ...entities })) fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), text);
	return root;
}
const codegen = (cwd: string, ...argv: string[]) => {
	const r = spawnSync('bun', [CLI, ...argv], { cwd, encoding: 'utf8' });
	return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
};
const LINE = "Write 'tenant_scoped: true'";

describe('an unscoped link to a tenant’s row', () => {
	const root = project({ company_topic: link('company', 'topic') });
	beforeAll(() => grantEverything(root));

	it('entity validate warns, and fails only when asked to be strict', () => {
		const { code, out } = codegen(root, 'entity', 'validate');
		expect(out).toContain(LINE);
		expect(code).toBe(0);
		expect(codegen(root, 'entity', 'validate', '--strict').code).toBe(1);
	});
	it('entity new warns and generates, and its JSON says it too', () => {
		const { code, out } = codegen(root, 'entity', 'new', '--all', '--force');
		expect(out).toContain(LINE);
		expect(code).toBe(0);
		expect(fs.existsSync(path.join(root, 'src/modules/company-topics'))).toBe(true);
		const json = JSON.parse(codegen(root, 'entity', 'new', '--all', '--dry-run', '--json').stdout);
		expect(json.warnings).toContainEqual(expect.stringContaining(LINE));
	});
});

/** An entity of a user's own mailbox, keyed by both and `key`. */
const mail = (name: string, plural: string, mailbox: string, key = '') =>
	`entity: { name: ${name}, plural: ${plural} }\nbehaviors: [user_tracking]\nfields: ${key ? `{ ${key}: { type: string, required: true } }` : '{}'}\nrelationships:\n` +
	`  user: { type: belongs_to, target: user, foreign_key: user_id }\n  mailbox: { type: ${mailbox}, target: mailbox, foreign_key: mailbox_id }\n` +
	`unique_indexes:\n  - { fields: [user_id, mailbox_id${key ? `, ${key}` : ''}], natural_key: true }\n`;

describe('entities that hold a user and one of their rows', () => {
	const PART = 'part_of, inverse: attachments';
	const set = {
		mailbox: 'entity: { name: mailbox, plural: mailboxes }\nbehaviors: [user_tracking]\nfields: {}\n',
		message: mail('message', 'messages', 'belongs_to', 'external_id'),
		folder: mail('folder', 'folders', 'belongs_to', 'path'),
		attachment: mail('attachment', 'attachments', PART, 'external_id'),
		read_marker: mail('read_marker', 'read_markers', 'belongs_to'),
		memo_user: link('memo', 'user', 'behaviors: [user_tracking]\n'),
	};
	const root = project(set);
	beforeAll(() => grantEverything(root));
	/** The entities a run says something about, by the first name in each warning about a link. */
	const warned = (out: string) => [...out.matchAll(/'(\w+)' links '/g)].map((m) => m[1]).sort();

	it('entity validate warns of the two whose key is the pair alone, and fails only when asked to be strict', () => {
		const { code, out } = codegen(root, 'entity', 'validate');
		expect(warned(out)).toEqual(['memo_user', 'read_marker']);
		expect(out).toContain("'foreign_key: with_user_id'");
		expect(out).toContain("take 'user_id' out of the natural key");
		expect(code).toBe(0);
		expect(codegen(root, 'entity', 'validate', '--strict').code).toBe(1);
	});
	it('entity new generates every one of them', () => {
		const { code, out } = codegen(root, 'entity', 'new', '--all', '--force');
		expect(warned(out)).toEqual(['memo_user', 'read_marker']);
		expect(code).toBe(0);
		for (const folder of ['messages', 'folders', 'attachments', 'read-markers', 'memo-users']) {
			expect([folder, fs.existsSync(path.join(root, 'src/modules', folder))]).toEqual([folder, true]);
		}
	});
});

describe('an end whose scope can’t be read', () => {
	const broken = {
		'a tenant column that is no uuid': 'entity: { name: depot, plural: depots }\ntenant_scoped: true\nfields: { tenant_id: { type: integer, required: true } }\n',
		'a pattern nothing registered': 'entity: { name: depot, plural: depots, pattern: Nope }\nfields: {}\n',
	};
	for (const [what, depot] of Object.entries(broken)) {
		it(`${what}: a sentence from both commands, and the graph still loads`, () => {
			const root = project({ depot, depot_topic: link('depot', 'topic') });
			for (const argv of [['entity', 'validate'], ['entity', 'new', '--all', '--force']]) {
				const { code, out } = codegen(root, ...argv);
				expect(code).toBe(1);
				expect(out).toContain('depot');
				expect(out).not.toMatch(/Internal Error|\n\s+at /);
			}
			expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
			// It answers with what is wrong beside the graph, and exits 1 for it (CLI-2 §4).
			const { code, stdout } = codegen(root, 'project', 'graph', '--json');
			expect(code).toBe(1);
			const { graph, errors } = JSON.parse(stdout);
			expect(graph.entities.depot_topic.linkEnds).toEqual(['depot', 'topic']);
			expect(errors).toContainEqual(expect.objectContaining({ entity: 'depot' }));
		});
	}
});
