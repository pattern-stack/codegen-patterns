/**
 * An app that vendored the sign-in starter before USER-1 keeps its own `connection.yaml`, open, and an upgrade served its
 * tokens without a word. Through the CLI, on each target: every command stops on it and nothing is written; the lines the
 * message prints, copied into the file, make the same project generate; the starter's file as it ships needs none.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';

import { applyEdits } from '../derived/_edits';
import type { Doc } from '../derived/sync/_sync';
import { grantEverything } from '../../../test/_grant-everything';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const STARTER = path.resolve(import.meta.dir, '../../../examples/auth-integrations/definitions/entities/connection.yaml');

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** The starter's file as it was: a `user_id` of its own, and nothing that closes it. */
function oldConnection(): Doc {
	const { api: _api, generate: _generate, ...doc } = yaml.parse(fs.readFileSync(STARTER, 'utf8')) as Doc;
	const { sync: _sync, ...block } = doc.entity as Doc;
	return { ...doc, entity: block, behaviors: ['timestamps'], fields: { user_id: { type: 'uuid', required: true, index: true }, ...(doc.fields as Doc) } };
}

const HONO = 'target: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\ngenerate: { trpc: true, mcp: true }\n';
const TARGETS: Record<string, { config: string; through: string; lines: string[] }> = {
	nest: { config: '', through: 'REST', lines: ["set 'api: false' at the top level"] },
	'nest, with live feeds': {
		config: 'generate: { frontend: true }\nfrontend: { sync: { mode: electric } }\n',
		through: 'REST and a live feed',
		lines: ["set 'api: false' at the top level"],
	},
	'pattern-stack': {
		config: HONO,
		through: 'REST, tRPC, MCP and the commands table',
		lines: ["set 'api: false' at the top level", "set 'generate: { commands: false }' at the top level"],
	},
};

function project(config: string, connection: string): { root: string; file: string } {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'encrypted-'));
	dirs.push(root);
	fs.mkdirSync(path.join(root, 'entities'));
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), `runtime: package\n${config}`);
	const file = path.join(root, 'entities', 'connection.yaml');
	fs.writeFileSync(file, connection);
	grantEverything(root);
	return { root, file };
}
const filesIn = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).sort();
function codegen(cwd: string, ...args: string[]) {
	const { exitCode, stdout } = Bun.spawnSync(['bun', CLI, ...args, '--json'], { cwd, env: { ...process.env, NO_COLOR: '1' } });
	return { code: exitCode, json: JSON.parse(stdout.toString()) as Record<string, any> };
}

describe("the sign-in starter's connection", () => {
	for (const [target, { config, through, lines }] of Object.entries(TARGETS)) {
		it(`${target}: an older copy stops every command, and the lines it prints are the way out`, () => {
			const { root, file } = project(config, yaml.stringify(oldConnection()));
			const before = filesIn(root);
			const said =
				`'connection' would give out access_token_encrypted and refresh_token_encrypted through ${through}. A column whose name ends in ` +
				"'_encrypted' never leaves the app, so close the entity. The app still reads it through its service, and a route of your own " +
				'gives out what you choose. Route files from an earlier run stay on disk, unused: delete them. What to write:';

			const validated = codegen(root, 'entity', 'validate');
			expect(validated.code).toBe(1);
			expect(validated.json.errors).toEqual([{ path: file, message: [said, ...lines.map((l) => `  • ${l}`)].join('\n') }]);
			for (const dry of [['--dry-run'], []]) {
				const generated = codegen(root, 'entity', 'new', '--all', '--force', ...dry);
				expect(generated.code).toBe(1);
				expect(generated.json).toMatchObject({ stopped: 'pre-flight', failed: [{ name: 'connection.yaml', file, message: said, details: lines }] });
			}
			expect(filesIn(root)).toEqual(before);

			const [closed] = applyEdits([oldConnection()], { name: 'connection', edits: lines });
			fs.writeFileSync(file, yaml.stringify(closed));
			expect(codegen(root, 'entity', 'validate').json).toMatchObject({ valid: true, errors: [] });
			expect(codegen(root, 'entity', 'new', '--all', '--dry-run').code).toBe(0);
		}, 60_000);

		it(`${target}: the one it ships passes`, () => {
			const { root } = project(config, fs.readFileSync(STARTER, 'utf8'));
			expect(codegen(root, 'entity', 'validate').json).toMatchObject({ valid: true, errors: [] });
			expect(codegen(root, 'entity', 'new', '--all', '--dry-run').code).toBe(0);
		}, 60_000);
	}

	it('on a target that generates tables only, an older copy passes', () => {
		const { root } = project('target: { database: sqlite, orm: drizzle }\n', yaml.stringify(oldConnection()));
		expect(codegen(root, 'entity', 'validate').json).toMatchObject({ valid: true, errors: [] });
	}, 60_000);
});

describe('an event that lists one in its payload', () => {
	const grant = { entity: { name: 'grant', plural: 'grants', table: 'grants' }, api: false, fields: { token_encrypted: { type: 'string' } } };
	const event = { type: 'grant_created', direction: 'change', aggregate: 'grant', payload: { grant_id: { type: 'uuid' }, token_encrypted: { type: 'string' } } };
	const said = (at: string) => new RegExp(`'grant_created' would carry 'token_encrypted' to everything that listens.*so take it out of '${at}'`);

	it('stops every command, in `events/*.yaml` and in `events:`, and generates without it', () => {
		const inFile = project('', yaml.stringify({ ...grant, emits: ['grant_created'] }));
		const file = path.join(inFile.root, 'events', 'grant_created.yaml');
		fs.mkdirSync(path.dirname(file));
		fs.writeFileSync(file, yaml.stringify(event));
		const inBlock = project('', yaml.stringify({ ...grant, events: [{ name: 'grant_created', queue: 'q', body: { grant_id: 'uuid', token_encrypted: 'string' } }] }));
		for (const [{ root }, at] of [[inFile, 'payload'], [inBlock, 'body']] as const) {
			const before = filesIn(root);
			for (const args of [['validate'], ['new', '--all', '--dry-run'], ['new', '--all', '--force']]) {
				const { code, json } = codegen(root, 'entity', ...args);
				expect(code).toBe(1);
				expect(JSON.stringify(json)).toMatch(said(at));
			}
			expect(filesIn(root)).toEqual(before);
		}
		fs.writeFileSync(file, yaml.stringify({ ...event, payload: { grant_id: event.payload.grant_id } }));
		expect(codegen(inFile.root, 'entity', 'validate').json).toMatchObject({ valid: true, errors: [] });
		expect(codegen(inFile.root, 'entity', 'new', '--all', '--dry-run').code).toBe(0);
	}, 60_000);
});
