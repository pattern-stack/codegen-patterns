/**
 * What is said of a link reaches the author through both commands that read the set (PART-3): `entity validate`, and
 * `entity new`, which goes on after a warning. An unscoped link onto a tenant's row stops both (KEY-1); an end whose scope
 * can't be read, which never generated, is a sentence and not a stack.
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
	topic: 'entity: { name: topic, plural: topics }\ntenant_scoped: false\nfields: {}\n',
	user: 'entity: { name: user, plural: users }\ntenant_scoped: false\nfields: {}\n',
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

describe('an unscoped link to a tenant’s row', () => {
	const REFUSAL =
		"'company_topic' links 'company', whose rows are a tenant's, and its own rows are not: every tenant that can list it sees which rows belong " +
		"together. Write 'tenant_scoped: true' on 'company_topic'. If every tenant is meant to see that, write 'cross_tenant: true' on its relationship 'company' instead.";
	const ONE = link('company', 'topic');
	const flat = (out: string) => out.replace(/\s+/g, ' ');
	const times = (out: string) => flat(out).split('every tenant that can list it').length - 1;

	it('is refused once, in the same words, by entity validate, a dry run and entity new, which writes nothing', () => {
		const root = project({ company_topic: ONE });
		grantEverything(root);
		for (const argv of [['entity', 'validate'], ['entity', 'new', '--all', '--dry-run'], ['entity', 'new', '--all', '--force']]) {
			const { code, out } = codegen(root, ...argv);
			expect([argv.join(' '), code]).toEqual([argv.join(' '), 1]);
			expect(flat(out)).toContain(REFUSAL);
			expect(times(out)).toBe(1);
		}
		expect(fs.existsSync(path.join(root, 'src'))).toBe(false);
	});
	it('either thing it says to write generates', () => {
		const ways = {
			'tenant_scoped: true': `tenant_scoped: true\n${ONE}`,
			'cross_tenant: true': ONE.replace('foreign_key: company_id }', 'foreign_key: company_id, cross_tenant: true }'),
		};
		for (const [line, text] of Object.entries(ways)) {
			expect(text).toContain(line);
			const root = project({ company_topic: text });
			grantEverything(root);
			expect([line, codegen(root, 'entity', 'validate', '--strict').code]).toEqual([line, 0]);
			const { code, out } = codegen(root, 'entity', 'new', '--all', '--force');
			expect([line, code === 0 ? '' : out]).toEqual([line, '']);
			expect(times(out)).toBe(0);
		}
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
