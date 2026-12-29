#!/usr/bin/env bun
/**
 * Access smoke (ACCESS-2c-2): a Hono app with identity, tRPC and MCP, in which every service method asks for its
 * permission. A member does what the `access:` block grants and gets a 403 that names the permission for the rest, nobody
 * gets a 401, an owner does everything; the same over the three ways in, on a Postgres in the check's own process (PGlite).
 * Then every command and a link's service (`asks-check.ts`), and a base that doesn't pass its grants on to its kinds
 * (`kinds-check.ts`).
 *
 *   bun test/smoke/run-smoke-access.ts          (KEEP_SMOKE_DIR=1 keeps the project)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDocument } from 'yaml';

import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { tscGateErrors } from './_consumer-errors';
import { runCommand } from './_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = `bun ${path.join(REPO_ROOT, 'src', 'cli', 'index.ts')}`;
const FIXTURES = path.join(import.meta.dirname, 'fixtures-hono-access');
const DEPS = [
	DRIZZLE_ORM,
	'pg@8',
	'zod@4',
	'hono@^4.13.0',
	'@hono/node-server@1',
	'@trpc/server@11',
	'@trpc/client@11',
	'@modelcontextprotocol/server@2',
	'@modelcontextprotocol/client@2',
	'@electric-sql/pglite',
	`@pattern-stack/wiring@file:${path.join(REPO_ROOT, 'packages', 'wiring')}`,
];
const DEV_DEPS = ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'];
// The scaffold reads a database URL when the app composes. Nothing connects to it.
const env = { ...process.env, FORCE_COLOR: '0', DATABASE_URL: 'postgresql://stub:stub@127.0.0.1:1/stub' };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-smoke-access-'));
const at = (...p: string[]) => path.join(dir, ...p);
const run = (cmd: string, cwd = dir): void => {
	console.log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit', env });
};

try {
	run('bun run build', path.join(REPO_ROOT, 'packages', 'wiring'));
	run('bun init -y');
	run(`bun add ${DEPS.join(' ')}`);
	run(`bun add -D ${DEV_DEPS.join(' ')}`);
	fs.rmSync(at('index.ts'), { force: true });
	run(`${CLI} project init --yes --with-tsconfig --runtime vendored --wiring pattern-stack --http hono`);
	run(`${CLI} subsystem install identity --yes`);

	// The app's own decisions: its ways in, and who may do what. Memberships are cached in memory, because the Postgres cache
	// listens on a connection of its own.
	const file = at('codegen.config.yaml');
	const config = parseDocument(fs.readFileSync(file, 'utf8'));
	config.setIn(['generate', 'trpc'], true);
	config.setIn(['generate', 'mcp'], true);
	config.setIn(['identity', 'requester', 'cache'], 'memory');
	config.set('access', parseDocument(fs.readFileSync(path.join(FIXTURES, 'access.yaml'), 'utf8')).get('access'));
	fs.writeFileSync(file, String(config));
	fs.mkdirSync(at('entities'), { recursive: true });
	fs.copyFileSync(path.join(import.meta.dirname, 'fixtures-hono-requester', 'project.yaml'), at('entities', 'project.yaml'));
	fs.copyFileSync(path.join(import.meta.dirname, 'fixtures-pattern-stack-usage', 'principal-source.ts'), at('src/identity/principal-source.ts'));
	// The access table's own fixture: `asset` doesn't pass a grant on to its kinds.
	for (const f of ['asset.yaml', 'image.yaml']) fs.copyFileSync(path.join(REPO_ROOT, 'test/fixtures/access/entities', f), at('entities', f));
	// A base with the default setting, a kind of it in another context, and one that is a part. And a link's other end.
	// And versions and logs that keep a `read` of their own, under an album and under a memo.
	for (const f of ['document', 'memo', 'photo', 'album', 'tag', 'album_edition', 'page', 'caption', 'album_change', 'album_view', 'memo_change']) fs.copyFileSync(path.join(FIXTURES, `${f}.yaml`), at(`entities/${f}.yaml`));
	fs.mkdirSync(at('junctions'), { recursive: true });
	fs.copyFileSync(path.join(FIXTURES, 'project_tag.yaml'), at('junctions/project_tag.yaml'));
	const checks = ['access-check.ts', 'asks-check.ts', 'kinds-check.ts'];
	for (const f of checks) fs.copyFileSync(path.join(FIXTURES, f), at('src', f));
	fs.copyFileSync(path.join(FIXTURES, 'database.ts'), at('src/database.ts'));
	run(`${CLI} entity new --all`);
	run(`${CLI} junction new --all`);
	run(`${CLI} project update --force --skip-skills --skip-subsystems`);

	const tsc = spawnSync('bunx', ['tsc', '--noEmit', '--skipLibCheck'], { cwd: dir, encoding: 'utf8' });
	const errors = tscGateErrors({ code: tsc.status, output: (tsc.stdout ?? '') + (tsc.stderr ?? '') }, dir);
	if (errors.length > 0) throw new Error(`${errors.length} typecheck errors:\n${errors.join('\n')}`);
	run('bunx drizzle-kit generate');
	for (const f of checks) run(`bun src/${f}`);
	console.log('PASS — access smoke');
} catch (err) {
	console.error(`\nFAIL — ${(err as Error).message}`);
	process.exitCode = 1;
} finally {
	if (process.env.KEEP_SMOKE_DIR === '1') console.log(`kept ${dir}`);
	else fs.rmSync(dir, { recursive: true, force: true });
}
