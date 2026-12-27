/**
 * The Studio demo project (STUDIO-0, #698).
 *
 * One function builds it, and both `just studio-demo` and the end-to-end test
 * call it — so what the test proves and what the owner demos are the same
 * project, not two that drifted.
 *
 * The entity set (account / contact / opportunity) is deliberately incomplete:
 * there is no contact ↔ opportunity link. Adding it through the Studio
 * relationship form is the demo.
 *
 * The project gets its own git repo with one commit, because `/api/diff` is a
 * real `git diff` in it — the baseline commit is what the diff pane shows
 * changes against.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../config/drizzle-version.js';
import { resolveCliEntry } from '../server/cli-runner.js';
import { ACTION_NAMES } from '../../access/actions.js';
import { addToAccessList, applyAccessEdits } from '../../cli/shared/access-edit.js';
import { SCAFFOLD_GRANT_SET, grantLine } from '../../derived/access/index.js';

export interface MaterializeOptions {
	/** Where to build the project. Created if missing; reused if present. */
	targetDir: string;
	/** Initialize a git repo and commit the baseline. Default true. */
	git?: boolean;
	/** Run `entity new --all` after copying the entities. Default true. */
	generate?: boolean;
	/**
	 * Postgres to point the project at. When set, a `drizzle.config.ts` and a
	 * `.env` are written and `drizzle-kit` + `drizzle-orm` are installed at the
	 * generator's own pinned versions — so Studio's `dbPush` step runs the
	 * PROJECT's kit (`bunx --no-install`), never a `@latest` fetched into a
	 * shared cache (#688).
	 */
	databaseUrl?: string;
	/** Receives each command as it runs. Default: silent. */
	onLog?: (line: string) => void;
}

export interface MaterializeResult {
	projectDir: string;
	entityFiles: string[];
	generated: boolean;
	gitInitialized: boolean;
	/** True when a drizzle config was written and the kit installed. */
	dbConfigured: boolean;
}

/** The checked-in demo entity YAMLs. */
export function demoEntitiesDir(): string {
	return path.join(import.meta.dirname, 'entities');
}

function run(
	command: string,
	args: string[],
	cwd: string,
	onLog?: (line: string) => void,
): void {
	onLog?.(`$ ${command} ${args.join(' ')}`);
	const res = spawnSync(command, args, {
		cwd,
		encoding: 'utf-8',
		env: { ...process.env, NO_COLOR: '1' },
	});
	if (res.status !== 0) {
		throw new Error(
			`${command} ${args.join(' ')} failed (${res.status}):\n${res.stderr || res.stdout}`,
		);
	}
	if (res.stdout && onLog) onLog(res.stdout.trimEnd());
}

export function materializeDemoProject(options: MaterializeOptions): MaterializeResult {
	const projectDir = path.resolve(options.targetDir);
	const doGit = options.git ?? true;
	const doGenerate = options.generate ?? true;
	const log = options.onLog;

	fs.mkdirSync(projectDir, { recursive: true });

	// A package.json so the project is a real node package — `project init`
	// writes none, and drizzle-kit / tsc would have nothing to anchor on.
	const pkgPath = path.join(projectDir, 'package.json');
	if (!fs.existsSync(pkgPath)) {
		fs.writeFileSync(
			pkgPath,
			JSON.stringify(
				{ name: 'codegen-studio-demo', private: true, type: 'module', version: '0.0.0' },
				null,
				2,
			) + '\n',
		);
	}

	const cli = resolveCliEntry();
	run(cli.command, [...cli.args, 'project', 'init', '--yes', '--with-tsconfig'], projectDir, log);

	// Copy the demo entities into whatever `project init` decided the entities
	// directory is, rather than assuming `entities/`.
	const entitiesDir = path.join(projectDir, 'entities');
	fs.mkdirSync(entitiesDir, { recursive: true });
	const entityFiles: string[] = [];
	for (const name of fs.readdirSync(demoEntitiesDir()).sort()) {
		if (!/\.ya?ml$/.test(name)) continue;
		const dest = path.join(entitiesDir, name);
		fs.copyFileSync(path.join(demoEntitiesDir(), name), dest);
		entityFiles.push(dest);
	}
	log?.(`copied ${entityFiles.length} demo entities into ${entitiesDir}`);

	// Who may do what (ACCESS-2c-1): the demo's entities are in no context, so each is granted by name, as an author does.
	const configFile = path.join(projectDir, 'codegen.config.yaml');
	const config = fs.readFileSync(configFile, 'utf8');
	const granted = addToAccessList(config, ['access', 'grant_sets', SCAFFOLD_GRANT_SET, 'grants'], [
		{ items: entityFiles.map((file) => grantLine({ entity: path.basename(file).replace(/\.ya?ml$/, '') }, ACTION_NAMES)) },
	]);
	if (granted === null) throw new Error(`${configFile} has no grant set '${SCAFFOLD_GRANT_SET}' to grant the demo's entities in`);
	fs.writeFileSync(configFile, applyAccessEdits(config, [granted]));

	if (doGenerate) {
		// One run settles the baseline commit: `entity new --all` wires every
		// `has_many` onto a later entity in a single pass (#815), and the
		// relationship smoke asserts a second run changes nothing.
		run(cli.command, [...cli.args, 'entity', 'new', '--all', '--force'], projectDir, log);
	}

	let dbConfigured = false;
	if (options.databaseUrl) {
		fs.writeFileSync(
			path.join(projectDir, 'drizzle.config.ts'),
			[
				"import { defineConfig } from 'drizzle-kit';",
				'',
				'export default defineConfig({',
				"  schema: './src/schema.ts',",
				"  out: './drizzle',",
				"  dialect: 'postgresql',",
				'  dbCredentials: {',
				// The demo's own database, whatever DATABASE_URL the shell holds: Studio's push must never reach another.
				"    url: '" + options.databaseUrl + "',",
				'  },',
				'});',
				'',
			].join('\n'),
		);
		fs.writeFileSync(path.join(projectDir, '.env'), `DATABASE_URL=${options.databaseUrl}\n`);
		// The generator's own versions: a kit of another line can't read this ORM's schema.
		run('bun', ['add', '-d', DRIZZLE_KIT, DRIZZLE_ORM], projectDir, log);
		dbConfigured = true;
	}

	let gitInitialized = false;
	if (doGit && !fs.existsSync(path.join(projectDir, '.git'))) {
		run('git', ['init', '-q'], projectDir, log);
		run('git', ['add', '-A'], projectDir, log);
		// -c so the commit works on a host with no global git identity.
		run(
			'git',
			[
				'-c',
				'user.name=codegen studio',
				'-c',
				'user.email=studio@pattern-stack.invalid',
				'commit',
				'-q',
				'-m',
				'baseline: codegen studio demo project',
			],
			projectDir,
			log,
		);
		gitInitialized = true;
	}

	return { projectDir, entityFiles, generated: doGenerate, gitInitialized, dbConfigured };
}
