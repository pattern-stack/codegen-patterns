#!/usr/bin/env bun
/**
 * Surfaces smoke: the five packages in `packages/` (crm, calendar, mail, transcript, messaging), from this checkout's source,
 * each with a generated adapter that gives the package's whole canonical record, through the generated sink and the generated
 * run on real Postgres (`fixtures-surfaces/check.ts`).
 *
 * 1. A fresh pattern-stack project, the packages linked, one entity and one invented provider per surface.
 * 2. `subsystem install events` and `integration`, `entity new --all`.
 * 3. Each emit-once adapter is given the smallest body over the records in memory (`fixtures-surfaces/records.ts`).
 * 4. `tsc` over the project: a key added to a canonical type fails here until the records give it.
 * 5. `codegen project database --push` into a database of its own, then the check.
 *
 *   bun test/smoke/run-smoke-surfaces.ts --postgres <url>     # the integration job (`APP_GATES`)
 *
 * KEEP_SMOKE_DIR=1 keeps the project.
 */

import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { grantEverything } from '../_grant-everything';
import { tscGateErrors } from './_consumer-errors';
import { runCommand } from './_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = `bun ${path.join(REPO_ROOT, 'src', 'cli', 'index.ts')}`;
const FIXTURES = path.join(import.meta.dirname, 'fixtures-surfaces');
const SURFACES = ['crm', 'calendar', 'mail', 'transcript', 'messaging'] as const;
/** The invented providers of `fixtures-surfaces/providers/`, by surface, each with its class prefix. */
const PROVIDERS = {
	crm: ['rolodex', 'Rolodex'],
	calendar: ['almanac', 'Almanac'],
	mail: ['postbox', 'Postbox'],
	transcript: ['scribe', 'Scribe'],
	messaging: ['chatter', 'Chatter'],
} as const;
/** The read primitives: the surface, the records it gives, their canonical type. */
const READS = [
	['calendar', 'meetings', 'CanonicalMeeting'],
	['mail', 'emails', 'CanonicalEmail'],
	['transcript', 'transcripts', 'CanonicalTranscript'],
	['messaging', 'messages', 'CanonicalMessage'],
] as const;

const POSTGRES_URL = (() => {
	const i = process.argv.indexOf('--postgres');
	return i === -1 ? null : (process.argv[i + 1] ?? null);
})();

const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

function run(cmd: string, cwd: string, env: Record<string, string> = {}): void {
	log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
}

/** Replaces one line of an emit-once adapter; a scaffold that no longer has it stops the smoke. */
function fill(source: string, from: string, to: string): string {
	if (source.split(from).length !== 2) throw new Error(`the adapter scaffold should hold one \`${from}\``);
	return source.replace(from, () => to);
}

function fillAdapters(dir: string): void {
	const file = (surface: (typeof SURFACES)[number]) => {
		const [slug] = PROVIDERS[surface];
		return path.join(dir, 'src/integrations', surface, 'adapters', slug, `${slug}-${surface}.adapter.ts`);
	};
	const records = "'../../../../records'";
	for (const [surface, list, type] of READS) {
		const [, prefix] = PROVIDERS[surface];
		const read = `${prefix}${type.replace('Canonical', '')}IncrementalRead`;
		let source = fs.readFileSync(file(surface), 'utf8');
		const body = (method: string, text: string) => {
			source = fill(source, `throw new Error('not implemented: ${read}.${method}');`, text);
		};
		body('enumerate', `yield ${list}.map((r, i) => ({ externalId: r.externalId, cursor: { at: i }, meta: {} }));`);
		body('hydrate', `return new Map(${list}.filter((r) => _ids.includes(r.externalId)).map((r) => [r.externalId, r]));`);
		body('toCanonical', `return _raw as ${type};`);
		fs.writeFileSync(file(surface), `import { ${list} } from ${records};\n${source}`);
	}
	const crm = fill(
		fs.readFileSync(file('crm'), 'utf8'),
		'Record<string, IChangeSource<unknown>> = {};',
		`Record<string, IChangeSource<unknown>> = {
    account: {
      label: 'rolodex-crm-account',
      async *listChanges() {
        for (const [at, record] of accounts.entries()) {
          yield { externalId: record.externalId, operation: 'updated' as const, record, cursor: { at }, source: 'poll' as const };
        }
      },
    },
  };`,
	);
	fs.writeFileSync(file('crm'), `import { accounts } from ${records};\n${crm}`);
}

function generate(dir: string): void {
	run('bun run build', path.join(REPO_ROOT, 'packages', 'wiring'));
	run('bun init -y', dir);
	run(`bun add ${DRIZZLE_ORM} pg@8 zod@4 @pattern-stack/wiring@file:${path.join(REPO_ROOT, 'packages', 'wiring')}`, dir);
	run(`bun add -D typescript@5 ${DRIZZLE_KIT} @types/bun @types/node @types/pg@8`, dir);
	// The packages' source (their `bun` export), and this checkout as the `@pattern-stack/codegen` their port types name.
	const scope = path.join(dir, 'node_modules/@pattern-stack');
	fs.mkdirSync(scope, { recursive: true });
	fs.symlinkSync(REPO_ROOT, path.join(scope, 'codegen'));
	for (const surface of SURFACES) fs.symlinkSync(path.join(REPO_ROOT, 'packages', `codegen-${surface}`), path.join(scope, `codegen-${surface}`));

	run(`${CLI} project init --yes --with-tsconfig --wiring pattern-stack --runtime vendored`, dir);
	const tsconfigPath = path.join(dir, 'tsconfig.json');
	const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
	tsconfig.compilerOptions.paths['@app/*'] = ['./src/*'];
	// The surface packages import their port's types from here: the branch's runtime, not the published package's.
	tsconfig.compilerOptions.paths['@pattern-stack/codegen/subsystems'] = [path.join(REPO_ROOT, 'runtime/subsystems/index.ts')];
	for (const surface of SURFACES) {
		tsconfig.compilerOptions.paths[`@pattern-stack/codegen-${surface}`] = [path.join(REPO_ROOT, `packages/codegen-${surface}/src/index.ts`)];
	}
	fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2));
	const configPath = path.join(dir, 'codegen.config.yaml');
	const config = fs.readFileSync(configPath, 'utf8');
	if (!/^paths:$/m.test(config)) throw new Error(`codegen.config.yaml has no \`paths:\`:\n${config}`);
	fs.writeFileSync(configPath, config.replace(/^paths:$/m, 'paths:\n  providers: definitions/providers'));

	fs.cpSync(path.join(FIXTURES, 'entities'), path.join(dir, 'entities'), { recursive: true });
	fs.cpSync(path.join(FIXTURES, 'providers'), path.join(dir, 'definitions/providers'), { recursive: true });
	// Each provider's client and strategy are the app's own; nothing calls them here.
	for (const [slug, prefix] of Object.values(PROVIDERS)) {
		const at = path.join(dir, 'src/integrations/providers', slug);
		fs.mkdirSync(at, { recursive: true });
		fs.writeFileSync(path.join(at, `${slug}.client.ts`), `export class ${prefix}Client {}\n`);
		fs.writeFileSync(path.join(at, `${slug}-oauth.strategy.ts`), `export class ${prefix}OAuthStrategy {\n\tasync resolve(): Promise<never> {\n\t\tthrow new Error('not called');\n\t}\n}\n`);
	}

	run(`${CLI} subsystem install events`, dir);
	run(`${CLI} subsystem install integration`, dir);
	grantEverything(dir);
	run(`${CLI} entity new --all --force`, dir);
	fillAdapters(dir);
	fs.copyFileSync(path.join(FIXTURES, 'records.ts'), path.join(dir, 'src/records.ts'));
	fs.copyFileSync(path.join(FIXTURES, 'check.ts'), path.join(dir, 'src/surfaces-check.ts'));
}

/** One statement on the server the `--postgres` URL names, from the project, which has `pg`. */
function admin(dir: string, url: string, sql: string): void {
	execSync(
		`bun -e "const { Client } = require('pg'); const c = new Client({ connectionString: process.argv[1] }); await c.connect(); await c.query(process.argv[2]); await c.end();" '${url}' '${sql}'`,
		{ cwd: dir, stdio: 'inherit' },
	);
}

function smoke(url: string): void {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-surfaces-'));
	const name = `surfaces_smoke_${process.pid}`;
	let made = false;
	try {
		generate(dir);
		log('$ bunx tsc --noEmit');
		const tsc = spawnSync('bunx', ['tsc', '--noEmit', '--skipLibCheck'], { cwd: dir, encoding: 'utf8' });
		const errors = tscGateErrors({ code: tsc.status, output: `${tsc.stdout ?? ''}${tsc.stderr ?? ''}` }, dir);
		if (errors.length > 0) throw new Error(`${errors.length} tsc error(s) in the generated project:\n${errors.join('\n')}`);

		admin(dir, url, `CREATE DATABASE ${name}`);
		made = true;
		const env = { DATABASE_URL: url.replace(/\/[^/?]*(\?|$)/, `/${name}$1`) };
		run(`${CLI} project database --push`, dir, env);
		run('bun src/surfaces-check.ts', dir, env);
	} finally {
		if (made) admin(dir, url, `DROP DATABASE ${name} WITH (FORCE)`);
		if (process.env.KEEP_SMOKE_DIR === '1') log(`kept ${dir}`);
		else fs.rmSync(dir, { recursive: true, force: true });
	}
}

if (POSTGRES_URL === null) {
	console.error('usage: run-smoke-surfaces.ts --postgres <url> (the smoke needs a Postgres; `just test-integration` passes one)');
	process.exit(1);
}
smoke(POSTGRES_URL);
log('smoke-surfaces PASS');
