/**
 * `entity new` of one entity renders the entities that refer to it (REF-2 §1): making a diary private gives the repository that
 * names it its list of checked references, by a `belongs_to`, by a field's `foreign_key:` and in a junction's payload.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';

import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const entity = (name: string, more: Record<string, unknown> = {}) => ({
	entity: { name, plural: `${name}s` },
	fields: { title: { type: 'string' } },
	...more,
});
const entities = {
	diary: entity('diary'),
	note: entity('note', { relationships: { diary: { type: 'belongs_to', target: 'diary', foreign_key: 'diary_id' } } }),
	memo: entity('memo', { fields: { kept_in: { type: 'uuid', foreign_key: 'diarys.id' } } }),
	bare: entity('bare'),
};

function codegen(cwd: string, ...args: string[]): void {
	const { exitCode, stdout, stderr } = Bun.spawnSync(['bun', CLI, ...args, '--json'], { cwd, env: { ...process.env, NO_COLOR: '1' } });
	if (exitCode !== 0) throw new Error(`codegen ${args.join(' ')}: ${stdout.toString()}${stderr.toString()}`);
}
function read(root: string, suffix: string): string {
	const found = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => path.basename(file) === suffix);
	expect(found).toHaveLength(1);
	return fs.readFileSync(path.join(root, found[0]!), 'utf8');
}

describe('entity new of one entity renders what refers to it (REF-2)', () => {
	it('gives each referrer its list once the target can be dropped', () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'checked-references-'));
		dirs.push(root);
		fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'runtime: package\n');
		for (const dir of ['entities', 'junctions']) fs.mkdirSync(path.join(root, dir), { recursive: true });
		const write = (name: string, doc: unknown) => fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), yaml.stringify(doc));
		for (const [name, doc] of Object.entries(entities)) write(name, doc);
		// A link with a key in its payload names its list from the start: `entity new` rewrites the manifest and not its files.
		fs.writeFileSync(
			path.join(root, 'junctions/note_bare.yaml'),
			yaml.stringify({ pattern: 'Junction', between: ['note', 'bare'], fields: { filed_in: { type: 'uuid', foreign_key: 'diarys.id' } } }),
		);
		grantEverything(root);
		codegen(root, 'entity', 'new', '--all', '--force');
		codegen(root, 'junction', 'new', '--all', '--force');
		expect(read(root, 'note-bare.repository.ts')).toContain('references: NOTE_BARES_REFERENCES,');
		expect(read(root, 'relations.ts')).toContain('export const NOTE_BARES_REFERENCES: readonly LinkEnd[] = [];');
		for (const name of ['note', 'memo']) expect(read(root, `${name}.repository.ts`)).not.toContain('_REFERENCES');

		write('diary', { ...entities.diary, behaviors: ['user_tracking'] });
		grantEverything(root);
		codegen(root, 'entity', 'new', 'entities/diary.yaml', '--force');

		const manifest = read(root, 'relations.ts');
		expect(manifest).toContain("{ table: schema.diarys, key: 'diaryId', scope: DIARYS_SCOPE },");
		expect(manifest).toContain("{ table: schema.diarys, key: 'keptIn', scope: DIARYS_SCOPE },");
		expect(manifest).toContain("{ table: schema.diarys, key: 'filedIn', scope: DIARYS_SCOPE },");
		for (const [name, constant] of [['note', 'NOTES_REFERENCES'], ['memo', 'MEMOS_REFERENCES']]) {
			expect(read(root, `${name}.repository.ts`)).toContain(`references: ${constant},`);
		}
		expect(read(root, 'bare.repository.ts')).not.toContain('_REFERENCES');
	}, 120_000);
});
