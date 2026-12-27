/**
 * A generated controller on disk without its guard stops `entity new`, unless this run writes it again. What the message
 * says is done here to the letter, and the next run passes.
 */
import { afterAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { refuseOlderGeneratedCode } from '../../../runtime/base-classes/read-surface';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
setDefaultTimeout(60_000);
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

/** A link is an entity (PART-3): the one a `relationship:` file was moved to, whose old module is where that file's went. */
const LINK_YAML =
	'entity: { name: person_note, plural: person_notes }\nfields: {}\nrelationships:\n  person: { type: belongs_to, target: person, foreign_key: person_id }\n' +
	'  note: { type: belongs_to, target: note, foreign_key: note_id }\nunique_indexes:\n  - { fields: [person_id, note_id], natural_key: true }\n';
const FILES: Record<string, string> = {
	'codegen.config.yaml': 'runtime: package\npaths:\n  entities: entities\n  backend_src: src\n',
	'entities/note.yaml': 'entity: { name: note, plural: notes }\nfields:\n  title: { type: string }\n',
	'entities/person.yaml': 'entity: { name: person, plural: persons }\nfields:\n  name: { type: string }\n',
	'entities/label.yaml': 'entity: { name: label, plural: labels }\nfields:\n  title: { type: string }\n',
	'junctions/note_label.yaml': 'pattern: Junction\nbetween: [note, label]\n',
	'entities/person_note.yaml': LINK_YAML,
};
let root: string;
const at = (rel: string) => path.join(root, rel);
function codegen(...args: string[]) {
	const { exitCode, stdout } = Bun.spawnSync(['bun', CLI, ...args, '--json'], { cwd: root, env: { ...process.env, NO_COLOR: '1' } });
	return { code: exitCode, json: JSON.parse(stdout.toString()) as Record<string, any> };
}
const NOTE = 'src/modules/notes/note.controller.ts';
const LINK = 'src/modules/person-notes/person-note.controller.ts';
/** As an older codegen wrote it: the same file with no guard. */
const older = (rel: string) => fs.writeFileSync(at(rel), fs.readFileSync(at(rel), 'utf8').replace(/^import \{ SignedInGuard \}.*\n/m, '').replace('@UseGuards(SignedInGuard)\n', ''));
/** The link's YAML goes, and with it the lines that grant it: a grant that names nothing is an error of its own. */
const dropLink = () => {
	fs.rmSync(at('entities/person_note.yaml'));
	const config = fs.readFileSync(at('codegen.config.yaml'), 'utf8');
	expect(config).toContain('{ entity: person_note,');
	fs.writeFileSync(at('codegen.config.yaml'), config.replace(/^.*\{ entity: person_note,.*\n/gm, ''));
};
const guarded = (rel: string) => /^@UseGuards\(SignedInGuard\)\n@Controller\(/m.test(fs.readFileSync(at(rel), 'utf8'));

beforeEach(() => {
	root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'open-controller-'));
	dirs.push(root);
	for (const [rel, text] of Object.entries(FILES)) {
		fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
		fs.writeFileSync(at(rel), text);
	}
	grantEverything(root);
	expect(codegen('entity', 'new', '--all', '--force').code).toBe(0);
	expect([guarded(NOTE), guarded(LINK)]).toEqual([true, true]);
});

describe('what `AccessModule` is told needs somebody signed in', () => {
	it('is every generated controller, an entity\'s and a relationship\'s, and nothing without one: a junction, `api: false`', () => {
		fs.writeFileSync(at('entities/secret.yaml'), 'entity: { name: secret, plural: secrets }\napi: false\nfields:\n  title: { type: string }\n');
		fs.writeFileSync(at('entities/term.yaml'), 'entity: { name: term, plural: terms }\nfields:\n  title: { type: string }\nqueries:\n  - { name: search, filters: [title] }\ngenerate: { writes: false }\n');
		grantEverything(root);
		for (const command of [['junction', 'new', '--all'], ['entity', 'new', '--all']]) expect([command, codegen(...command, '--force').code]).toEqual([command, 0]);
		const controllers = (fs.readdirSync(at('src/modules'), { recursive: true }) as string[]).filter((f) => f.endsWith('.controller.ts'));
		for (const f of controllers) expect([f, guarded(`src/modules/${f}`)]).toEqual([f, true]);
		const folders = new Set(controllers.map((f) => path.dirname(f)));
		const [, routed] = /routed: \[([^\]]*)\]/.exec(fs.readFileSync(at('src/generated/modules.ts'), 'utf8'))!;
		expect(routed!.split(', ')).toEqual(["'label'", "'note'", "'person'", "'person_note'", "'term'"]);
		expect([...folders].sort()).toEqual(['labels', 'notes', 'person-notes', 'persons', 'terms']);
	}, 120_000);
});

describe('a generated controller from before every generated route needed a sign-in', () => {
	it("no entity's stops `entity new --all`, a link's neither: this run writes each again", () => {
		older(NOTE);
		older(LINK);
		expect(codegen('entity', 'new', '--all', '--force').code).toBe(0);
		expect([guarded(NOTE), guarded(LINK)]).toEqual([true, true]);
	});

	/** The controller a `relationship:` file printed: its banner names that file. */
	const olderKinds = () => {
		older(LINK);
		fs.writeFileSync(at(LINK), fs.readFileSync(at(LINK), 'utf8').replace('entities/person_note.yaml', 'relationships/person_note.yaml'));
	};
	const failed = (...args: string[]) => {
		const { code, json } = codegen('entity', 'new', ...args);
		return { code, failed: (json.failed ?? []) as { file: string; message: string; details: string[] }[] };
	};

	it("a `relationship:` file's, whose link writes the same files, is written over", () => {
		olderKinds();
		// A run for another entity leaves it alone, and says which one writes it.
		expect(failed('entities/label.yaml', '--force')).toMatchObject({ code: 1, failed: [{ file: at(LINK), details: ["run 'codegen entity new --all'"] }] });
		expect(codegen('entity', 'new', '--all', '--force').code).toBe(0);
		expect(guarded(LINK)).toBe(true);
	});

	for (const [how, link] of Object.entries({
		'a `context:` of its own': LINK_YAML.replace('plural: person_notes', 'plural: person_notes, context: crm'),
		'another `plural:`': LINK_YAML.replace('plural: person_notes', 'plural: authorships, table: person_notes'),
		'no routes': `${LINK_YAML}api: false\n`,
	})) {
		it(`a \`relationship:\` file's stops every run when its link has ${how}: nothing writes it again`, () => {
			olderKinds();
			fs.writeFileSync(at('entities/person_note.yaml'), link);
			const stopped = failed('--all', '--force');
			expect(stopped).toMatchObject({ code: 1, failed: [{ file: at(LINK) }] });
			expect(stopped.failed[0]!.message).toStartWith(`the routes of this generated controller answer without a sign-in (${LINK})`);
			expect(stopped.failed[0]!.details[0]).toEndWith('that kind is gone: a link is an entity, with files of its own. Delete the file and its module');
			fs.rmSync(path.dirname(at(LINK)), { recursive: true });
			expect(codegen('entity', 'new', '--all', '--force').code).toBe(0);
		});
	}

	it("an entity's own, left behind in the folder it had before, stops the run that writes the new one", () => {
		older(NOTE);
		fs.writeFileSync(at('entities/note.yaml'), FILES['entities/note.yaml']!.replace('plural: notes', 'plural: notes, context: crm'));
		expect(failed('--all', '--force')).toMatchObject({
			code: 1,
			failed: [{ file: at(NOTE), details: ["'note' writes no controller here any more (entities/note.yaml): delete the file, and its module if the entity's files go to another folder now"] }],
		});
	});

	it('an app that takes the new package does what its stop at start names, in that order, and every controller has the guard', () => {
		let said = '';
		try {
			refuseOlderGeneratedCode('it');
		} catch (err) {
			said = (err as Error).message;
		}
		const commands = [...said.matchAll(/`codegen ([a-z]+ new --all)`/g)].map(([, command]) => command!.split(' '));
		expect(commands.map(([noun]) => noun)).toEqual(['entity', 'junction']);
		older(NOTE);
		older('src/modules/persons/person.controller.ts');
		older(LINK);
		for (const command of commands) expect([command, codegen(...command, '--force').code]).toEqual([command, 0]);
		expect([NOTE, 'src/modules/persons/person.controller.ts', LINK].map(guarded)).toEqual([true, true, true]);
	});

	it('one with lines above its banner is still a generated one', () => {
		olderKinds();
		dropLink();
		fs.writeFileSync(at(LINK), `/* eslint-disable */\n// Copyright (c) the app's authors. A licence header.\n\n${fs.readFileSync(at(LINK), 'utf8')}`);
		const { code, json } = codegen('entity', 'new', '--all', '--dry-run');
		expect([code, json.failed.map((f: { file: string }) => f.file)]).toEqual([1, [at(LINK)]]);
	});

	it("one that only quotes the banner, in a string or in the middle of a line, is the app's own", () => {
		const banner = '// @generated by @pattern-stack/codegen from entities/note.yaml ';
		fs.writeFileSync(at('src/modules/health.controller.ts'), `const quoted = '${banner}';\nconst also = 1; ${banner}\n@Controller('health')\nexport class HealthController {}\n`);
		expect(codegen('entity', 'new', '--all', '--dry-run').code).toBe(0);
	});

	it('one whose author wrote the guard in by hand passes', () => {
		olderKinds();
		dropLink();
		fs.writeFileSync(at(LINK), fs.readFileSync(at(LINK), 'utf8').replace("@Controller('", "@UseGuards(OurOwn, SignedInGuard)\n@Controller('"));
		expect(codegen('entity', 'new', '--all', '--dry-run').code).toBe(0);
	});

	it("another entity's stops a run for one", () => {
		older(NOTE);
		const { code, json } = codegen('entity', 'new', 'entities/person.yaml', '--force');
		expect([code, json.failed.map((f: { file: string; details: string[] }) => [f.file, f.details])]).toEqual([1, [[at(NOTE), ["run 'codegen entity new --all'"]]]]);
		expect(codegen('entity', 'new', 'entities/note.yaml', '--force').code).toBe(0);
	});

	it("one whose YAML can't be read is no file to delete", () => {
		older(NOTE);
		fs.writeFileSync(at('entities/note.yaml'), 'entity: { name: note\nfields: [');
		const { code, json } = codegen('entity', 'new', 'entities/person.yaml', '--force');
		const said = json.failed.find((f: { file: string }) => f.file === at(NOTE));
		expect([code, said?.details]).toEqual([1, ["run 'codegen entity new --all'"]]);
	});

	it('one whose YAML is gone says so; a controller of the app\'s own is its own', () => {
		older(LINK);
		dropLink();
		fs.writeFileSync(at('src/modules/health.controller.ts'), "@Controller('health')\nexport class HealthController {}\n");
		const { code, json } = codegen('entity', 'new', '--all', '--dry-run');
		expect([code, json.failed.map((f: { file: string }) => f.file)]).toEqual([1, [at(LINK)]]);
		expect(json.failed[0].details[0]).toStartWith('its YAML is gone (entities/person_note.yaml): delete the file and its module');
	});
});
