/**
 * FAM-2 — an entity rendered alone re-renders every file that prints what it changed about a scope: rendering it must leave
 * the bytes rendering everything does. Through the real CLI, because a file left behind keeps a repository that reads rows it
 * should hide.
 */
import { afterAll, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { grantEverything } from '../../../test/_grant-everything';

setDefaultTimeout(120_000);

const REPO = path.resolve(import.meta.dir, '../../..');
const partOf = (owner: string) => `  ${owner}: { type: part_of, target: ${owner}, foreign_key: ${owner}_id, inverse: ${owner}_parts }\n`;

fs.mkdirSync(path.join(REPO, 'test/tmp'), { recursive: true });
const root = fs.mkdtempSync(path.join(REPO, 'test/tmp/lone-render-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** A project of `entities` (name → YAML body), rendered whole. `change` edits one of them and renders it alone. */
function project(name: string, entities: Record<string, string>) {
	const cwd = path.join(root, name);
	fs.mkdirSync(path.join(cwd, 'entities'), { recursive: true });
	fs.writeFileSync(path.join(cwd, 'codegen.config.yaml'), 'runtime: vendored\npaths:\n  entities: entities\n');
	const write = (entity: string, body: string) =>
		fs.writeFileSync(path.join(cwd, `entities/${entity}.yaml`), `entity: { name: ${entity}, plural: ${entity}s }\n${body}`);
	const render = (...args: string[]) => {
		const r = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), 'entity', 'new', ...args, '--force'], { cwd, encoding: 'utf8' });
		expect(r.status, r.stdout + r.stderr).toBe(0);
	};
	const tree = (): Record<string, string> => {
		const dir = path.join(cwd, 'src');
		const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).sort();
		return Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
	};
	for (const [entity, body] of Object.entries(entities)) write(entity, body);
	grantEverything(cwd);
	render('--all');
	return {
		/** `stale`: what the lone render left behind. `changed`: what the edit changes, so the comparison is about something. */
		change(entity: string, body: string) {
			const before = tree();
			write(entity, body);
			render(`entities/${entity}.yaml`);
			const alone = tree();
			render('--all');
			const all = tree();
			const differs = (from: Record<string, string>) => Object.keys(all).filter((f) => from[f] !== all[f]);
			return { stale: differs(alone), changed: differs(before) };
		},
	};
}

it('an owner that gains soft_delete reaches the base of a part that is a family child, its parts and its referrers', () => {
	const reel = 'fields: { name: { type: string } }\n';
	const { stale, changed } = project('album', {
		reel,
		item: 'discriminator: kind\nfields: { kind: { type: enum, choices: [clip, text], required: true } }\n',
		clip: `inherits: item\nfields: { seconds: { type: integer } }\nrelationships:\n${partOf('reel')}`,
		tag: `fields: { label: { type: string } }\nrelationships:\n${partOf('item')}`,
		tag_note: `fields: { body: { type: string } }\nrelationships:\n${partOf('tag')}`,
		order: 'fields: { size: { type: string } }\nrelationships:\n  item: { type: belongs_to, target: item, foreign_key: item_id }\n',
	}).change('reel', `behaviors: [soft_delete]\n${reel}`);
	expect(stale).toEqual([]);
	expect(changed).toEqual(
		expect.arrayContaining([
			'modules/items/item.repository.ts',
			'modules/orders/order.shapes.ts',
			'modules/tag-notes/tag-note.repository.ts',
			'modules/tags/tag.repository.ts',
		]),
	);
});

it("an owner of a base that gains user_tracking reaches the base's children and their parts", () => {
	const checklist = 'fields: { title: { type: string } }\n';
	const item = `discriminator: kind\nfields: { kind: { type: enum, choices: [photo, text], required: true } }\nrelationships:\n${partOf('checklist')}`;
	const { stale, changed } = project('checklist', {
		checklist,
		item,
		photo: 'inherits: item\nfields: { url: { type: string } }\n',
		photo_tag: `fields: { label: { type: string } }\nrelationships:\n${partOf('photo')}`,
	}).change('checklist', `behaviors: [user_tracking]\n${checklist}`);
	expect(stale).toEqual([]);
	expect(changed).toEqual(expect.arrayContaining(['modules/photo-tags/photo-tag.repository.ts', 'modules/photos/photo.repository.ts']));
});

it('a base that gains soft_delete, rendered alone, reaches its children', () => {
	const item = 'discriminator: kind\nfields: { kind: { type: enum, choices: [photo, text], required: true } }\n';
	const { stale, changed } = project('kinds', {
		item,
		photo: 'inherits: item\nfields: { url: { type: string } }\n',
		photo_tag: `fields: { label: { type: string } }\nrelationships:\n${partOf('photo')}`,
	}).change('item', `behaviors: [soft_delete]\n${item}`);
	expect(stale).toEqual([]);
	expect(changed).toEqual(expect.arrayContaining(['modules/photo-tags/photo-tag.repository.ts', 'modules/photos/photo.repository.ts']));
});
