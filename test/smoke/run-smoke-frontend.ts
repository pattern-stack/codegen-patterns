#!/usr/bin/env bun
/**
 * Frontend smoke harness — does the emitted frontend tree COMPILE (FE-0, #620).
 *
 * The gap this closes: until now the emitted frontend tree was type-checked
 * nowhere. `test/frontend-golden` compares bytes and says so in its own header
 * — the baseline tsconfig cannot resolve `@pattern-stack/frontend-patterns`. So a dependency set that made the emitted
 * collections uncompilable shipped unnoticed: the four `@tanstack/*` packages
 * resolved four different `@tanstack/db` copies and
 * `createCollection(electricCollectionOptions(...))` failed with a `sync.sync`
 * type mismatch naming two of them. See `docs/specs/FE-0.md`.
 *
 *  1. Fresh tmp project, `bun init`.
 *  2. Write the version-pairing contract into package.json — dependencies AND
 *     the `overrides` entry — using `mergeFrontendDeps`, the SAME function the
 *     CLI uses, so the gate exercises the emitted contract rather than a
 *     hand-written copy of it. Then `bun install` it for real, from npm.
 *  3. Assert exactly ONE `@tanstack/db` is installed. A future range change
 *     that re-splits the tree then names itself instead of surfacing as an
 *     opaque TS2769 three steps later.
 *  4. `codegen project init` + `entity new --all` + `junction new --all` with
 *     `generate.frontend: true`.
 *  5. Supply the one CONSUMER-OWNED module the contract requires, the auth function
 *     (`@/lib/collections/auth`), from `test/smoke/fixtures-frontend/consumer/`,
 *     mapped by a tsconfig path. Nothing codegen emits is stubbed, and no generated
 *     file imports from the app's database package.
 *  6. `bunx tsc --noEmit` over the emitted tree, scoped through
 *     `_consumer-errors.ts` BY LOCATION ONLY. No message filters, no directory
 *     carve-outs, no predicate added to that helper (charter I9, GATE-2).
 *  7. Run what types can't show (`fixtures-frontend/run/`), mounted with the real packages: the write hooks of a live
 *     entity, over a fake server (they once compiled and sent nothing); how a live feed is asked for, by its name, for the
 *     session the page was told of; what a page says of a feed that is refused or can't be reached, over the real gateway
 *     and a fake Electric; how a feed's and REST's dates are read, and that a link's rows with two roles stay two; and that
 *     a page holds one session's rows: a change of person with everything mounted, at each step after an answer, and under
 *     StrictMode, `<Suspense>`, a server render and two `<Session>`s.
 *  8. Clean up unless KEEP_SMOKE_DIR=1.
 *
 * FE-REL (#589) added the second half of step 6. Compiling the emitted tree
 * proves it is VALID TypeScript; it does not prove the graph accessors are
 * typed usefully — accessors typed `any` would compile perfectly. So
 * `fixtures-frontend/usage/` is compiled alongside it: consumer-shaped code in
 * which every property FE-REL §5 promises is a real assignment, and every
 * error it promises is a real `@ts-expect-error`. `tsc` fails if one of those
 * stops being an error, so the gate cannot rot into a no-op.
 *
 * Installs from live npm like every other smoke here (~12 s, ~110 packages on
 * a warm bun cache). Nothing is vendored or stubbed: a pinned local copy would
 * hide exactly the class of defect this exists to catch.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { grantEverything } from '../_grant-everything';
import { tscGateErrors } from './_consumer-errors';
import { mergeFrontendDeps } from '../../src/cli/shared/init-scaffold';
import { runCommand } from './_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');
const FIXTURES = path.join(REPO_ROOT, 'test', 'smoke', 'fixtures-frontend');
const KEEP = process.env.KEEP_SMOKE_DIR === '1';

/**
 * Deps the emitted frontend does NOT import but the toolchain needs: React (a
 * peer of the sync layer and of `@tanstack/react-db`) and TypeScript itself; and `happy-dom`, the page `fixtures-frontend/run/` is run on. The emitted-tree deps come from `FRONTEND_EMITTED_DEPS`
 * via `mergeFrontendDeps` — they are NOT duplicated here, so this harness can
 * never drift from the contract it is gating.
 */
const TOOLCHAIN_DEPS = ['react@^19', 'react-dom@^19'];
const TOOLCHAIN_DEV_DEPS = ['typescript@5', '@types/react@^19', '@types/react-dom@^19', 'happy-dom@^20'];

const t0 = Date.now();
const elapsed = (): string => `[+${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`;
const log = (msg: string): void => console.log(`${elapsed()} ${msg}`);
const logError = (msg: string): void => console.error(`${elapsed()} [FAIL] ${msg}`);

function run(cmd: string, cwd: string): void {
	log(`$ ${cmd}`);
	runCommand(cmd, { cwd, stdio: 'inherit' });
}

/** `code` is null when the command was killed or never started: `tscGateErrors` reads that as the failure it is (#298). */
function runSilent(cmd: string, cwd: string): { code: number | null; out: string; err: string } {
	const parts = cmd.split(' ');
	const r = spawnSync(parts[0]!, parts.slice(1), { cwd, encoding: 'utf-8' });
	return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Every installed copy of a package, as `<relative dir> -> <version>`. */
function installedCopies(tmpDir: string, pkg: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		const nm = path.join(dir, 'node_modules');
		if (!fs.existsSync(nm)) return;
		const candidate = path.join(nm, pkg);
		if (fs.existsSync(path.join(candidate, 'package.json'))) {
			const version = JSON.parse(
				fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'),
			).version as string;
			out.push(`${path.relative(tmpDir, candidate)} -> ${version}`);
		}
		for (const entry of fs.readdirSync(nm, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const child = path.join(nm, entry.name);
			// Scoped dirs (`@tanstack`) hold packages one level deeper.
			if (entry.name.startsWith('@')) {
				for (const scoped of fs.readdirSync(child, { withFileTypes: true })) {
					if (scoped.isDirectory()) walk(path.join(child, scoped.name));
				}
			} else {
				walk(child);
			}
		}
	};
	walk(tmpDir);
	return [...new Set(out)].sort();
}

function cleanup(dir: string): void {
	if (KEEP) {
		log(`keeping tmp dir (KEEP_SMOKE_DIR=1): ${dir}`);
		return;
	}
	try {
		fs.rmSync(dir, { recursive: true, force: true });
		log(`cleaned up ${dir}`);
	} catch (err: unknown) {
		logError(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function main(): Promise<number> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-smoke-frontend-'));
	log(`tmp dir: ${tmpDir}`);
	let exitCode = 0;

	try {
		// 1. Fresh project.
		run('bun init -y', tmpDir);

		// 2. The version-pairing contract, written by the CLI's own merge so this
		//    harness cannot drift from it, then installed for real.
		const pkgPath = path.join(tmpDir, 'package.json');
		const merged = mergeFrontendDeps(fs.readFileSync(pkgPath, 'utf8'));
		if (merged.parseError) throw new Error(`package.json unparseable: ${merged.parseError}`);
		if (merged.unchanged) throw new Error('mergeFrontendDeps added nothing to a fresh package.json');
		fs.writeFileSync(pkgPath, merged.content);
		log(`frontend contract merged: ${merged.added.join(', ')}`);
		run('bun install', tmpDir);
		run(`bun add ${TOOLCHAIN_DEPS.join(' ')}`, tmpDir);
		run(`bun add -D ${TOOLCHAIN_DEV_DEPS.join(' ')}`, tmpDir);

		// 3. One @tanstack/db, or the emitted collections cannot be typed.
		const dbCopies = installedCopies(tmpDir, path.join('@tanstack', 'db'));
		for (const copy of dbCopies) log(`  @tanstack/db: ${copy}`);
		if (dbCopies.length !== 1) {
			throw new Error(
				`expected exactly 1 installed @tanstack/db, found ${dbCopies.length}:\n  ` +
					`${dbCopies.join('\n  ')}\n` +
					'Every copy is a separate type identity, so the emitted collections stop ' +
					'compiling. See docs/specs/FE-0.md: the lockstep pins (FRONTEND_LOCKSTEP_DEPS) ' +
					'and FRONTEND_DEP_OVERRIDES, both in src/emitters/frontend/deps.ts, keep it at one.',
			);
		}

		// 4. Scaffold + generate with the frontend pipeline on.
		run(`bun ${CLI_PATH} project init --yes --with-tsconfig --runtime package`, tmpDir);

		// `project init` writes `generate.frontend` from what the scanner detected,
		// which for a fresh directory is `false` and there is no `--frontend` flag.
		// Edit the block in place — appending a second `generate:` key produces a
		// YAML document whose second mapping silently loses to the first.
		const configPath = path.join(tmpDir, 'codegen.config.yaml');
		const config = parseYaml(fs.readFileSync(configPath, 'utf8')) as {
			generate?: Record<string, unknown>;
		};
		// ARCH-0 (#677) deleted `generate.architecture` — clean-lite-ps is the only
		// backend pipeline and writing the key is now an unknown-key error.
		config.generate = { ...config.generate, frontend: true };
		// The set is about what the Electric collections and the graph over them compile to, and its junction takes the project's mode.
		config.frontend = { ...config.frontend, sync: { mode: 'electric' } };
		fs.writeFileSync(configPath, stringifyYaml(config, { indent: 2 }));

		const entitiesDir = path.join(tmpDir, 'entities');
		fs.mkdirSync(entitiesDir, { recursive: true });
		for (const folder of ['entities', 'custom-fields']) {
			for (const f of fs.readdirSync(path.join(FIXTURES, folder))) {
				fs.copyFileSync(path.join(FIXTURES, folder, f), path.join(entitiesDir, f));
				log(`copied fixture: ${f}`);
			}
		}

		// Junctions live in their own directory, and the entity pipeline must run
		// FIRST: the junction templates inject fan-out methods into parent
		// services that do not exist until `entity new` has written them.
		const junctionsDir = path.join(tmpDir, 'junctions');
		fs.mkdirSync(junctionsDir, { recursive: true });
		for (const f of fs.readdirSync(path.join(FIXTURES, 'junctions'))) {
			fs.copyFileSync(path.join(FIXTURES, 'junctions', f), path.join(junctionsDir, f));
			log(`copied junction fixture: ${f}`);
		}

		grantEverything(tmpDir);
		run(`bun ${CLI_PATH} entity new --all --force`, tmpDir);
		run(`bun ${CLI_PATH} junction new --all --force`, tmpDir);

		// The emitter is opt-in; if it silently did not run, this gate would pass
		// without compiling anything it is supposed to gate.
		const frontendDir = path.join(tmpDir, 'apps', 'frontend', 'src', 'generated');
		if (!fs.existsSync(path.join(frontendDir, 'index.ts'))) {
			throw new Error(
				`frontend emitter produced nothing at ${path.relative(tmpDir, frontendDir)} — ` +
					'`generate.frontend: true` did not take effect',
			);
		}
		for (const required of [
			'collections/account.ts', // electric branch — where FE-0's failure was
			'collections/contact.ts', // api branch
			// NAME-2 (#695): filesystem kebab. The junction's TABLE stays
			// `opportunity_tags` and its YAML stays `junctions/opportunity_tag.yaml`;
			// only the emitted stem is kebab, and the collections barrel exports it
			// under that spelling.
			'collections/opportunity-tag.ts', // the junction's link rows (FE-REL)
			'store/resolvers.ts', // belongs_to FK resolver
			'store/index.ts', // createStore wiring
			'graph/descriptor.ts', // the client relation graph (FE-REL §3)
			'graph/account.ts', // self-ref to-one + has_many branch
			'graph/opportunity.ts', // the junction `through` hop
			'graph/tag.ts', // the junction's other parent
			'graph/index.ts',
			'graph/meeting.ts', // RFC-0006 §3.4: the inner-joined child-to-base hop + <Child>WithBase
			'graph/communication.ts', // the base's edge to each child
			'sync/live.ts', // the one talker to a feed: what is wrong with one
			'entities/communication-part.ts', // a base whose every kind has a child: no create route
		]) {
			if (!fs.existsSync(path.join(frontendDir, required))) {
				throw new Error(`frontend emitter did not write ${required}`);
			}
		}

		// SYNC-1: `billing_secret` is `api: false`, so nothing in the frontend may name it, and `account` keeps the rest.
		for (const file of fs.readdirSync(frontendDir, { recursive: true, encoding: 'utf8' })) {
			const full = path.join(frontendDir, file);
			if (/billing-secret/.test(file)) throw new Error(`${file} was emitted for an entity with no API`);
			if (fs.statSync(full).isFile() && /billingSecret(?!Id)|BillingSecret/.test(fs.readFileSync(full, 'utf8'))) {
				throw new Error(`${file} names billing_secret, which has no API: the browser can never load it`);
			}
		}

		// SYNC-3: the browser's row types are generated, so nothing comes from the app's database package.
		for (const file of fs.readdirSync(frontendDir, { recursive: true, encoding: 'utf8' })) {
			const full = path.join(frontendDir, file);
			if (fs.statSync(full).isFile() && /(\bfrom\s+|\bimport\()['"]@repo\/db/.test(fs.readFileSync(full, 'utf8'))) {
				throw new Error(`${file} imports from @repo/db: a generated frontend imports nothing the app wrote but the auth function`);
			}
		}

		// FE-REL §4.4: a live accessor names nothing of `contact`, which isn't live: not in its include type, not in a query,
		// not in what `useFeedProblem` is asked. `usage/graph-usage.ts` holds that asking for it doesn't compile.
		for (const file of ['account.ts', 'opportunity.ts']) {
			const found = /contacts?\b|Contact/.exec(fs.readFileSync(path.join(frontendDir, 'graph', file), 'utf8'));
			if (found) throw new Error(`graph/${file} names '${found[0]}': a relation to what isn't live was not left out`);
		}

		// `contact` is `sync: api`, so FE-REL §4.3 defers its accessors to REL-2.
		// That is a DEFERRAL, and a deferral that is not visible is a silent drop
		// (charter I9) — so assert both halves: no module, and the descriptor
		// says why.
		if (fs.existsSync(path.join(frontendDir, 'graph', 'contact.ts'))) {
			throw new Error(
				'graph/contact.ts was emitted for a `sync: api` entity — §4.3 defers those to REL-2',
			);
		}
		const descriptor = fs.readFileSync(
			path.join(frontendDir, 'graph', 'descriptor.ts'),
			'utf8',
		);
		if (!descriptor.includes('Accessors deliberately NOT emitted')) {
			throw new Error('graph/descriptor.ts does not record the api-mode deferral');
		}

		// RFC-0006 §3.4 (A13): the child-to-base hop is an INNER join, in the graph
		// accessor and in the `WithBase` fragment alike. The type gate in `usage/` proves
		// what the accessor is typed AS; this proves what it RUNS — a left join with the
		// right type would leave a child on the client with no base.
		const meetingGraph = fs.readFileSync(path.join(frontendDir, 'graph', 'meeting.ts'), 'utf8');
		for (const [needle, why] of [
			['.innerJoin({ communication: communicationCollection }', 'the root query joins the base inner'],
			['.innerJoin({ base: communicationCollection }', 'the WithBase fragment joins the base inner'],
		] as const) {
			if (!meetingGraph.includes(needle)) throw new Error(`graph/meeting.ts: ${why} (missing \`${needle}\`)`);
		}
		if (/\.(join|leftJoin)\(\{ (communication|base): /.test(meetingGraph)) {
			throw new Error('graph/meeting.ts left-joins the child-to-base hop; RFC-0006 §3.4 says inner');
		}

		// D14: `communication_part` has soft_delete, so a child's inner hop to it also drops a soft-deleted base
		// (the backend's base-lifecycle EXISTS); `communication` has none, so `meeting` carries no filter.
		const partGraph = fs.readFileSync(path.join(frontendDir, 'graph', 'transcript_communication_part.ts'), 'utf8');
		for (const needle of [
			'.where(({ communicationPart }) => isNull(communicationPart.deletedAt))',
			'.where(({ base }) => isNull(base.deletedAt))',
		]) {
			if (!partGraph.includes(needle)) throw new Error(`graph/transcript_communication_part.ts: missing \`${needle}\``);
		}
		if (meetingGraph.includes('deletedAt')) throw new Error('graph/meeting.ts filters deletedAt for a base with no soft_delete');

		// RFC-0006 §4.1 (S5): `communication_part` has a child for every kind, so the
		// backend generates no `POST /communication_parts`. Nothing emitted may aim a
		// mutation at it; `communication` keeps a base-only kind and keeps its create.
		const emitted = (rel: string): string => fs.readFileSync(path.join(frontendDir, rel), 'utf8');
		if (/'POST'/.test(emitted('api/communication-part.ts'))) {
			throw new Error('api/communication-part.ts emits a POST for a base with no create route');
		}
		if (/useCreateCommunicationPart\b/.test(emitted('entities/communication-part.ts') + emitted('entities/index.ts'))) {
			throw new Error('a useCreateCommunicationPart hook is emitted for a base with no create route');
		}
		if (!/'POST'/.test(emitted('api/communication.ts')) || !/useCreateCommunication\b/.test(emitted('entities/communication.ts'))) {
			throw new Error('communication keeps a base-only kind, so it must keep its create route');
		}

		// RFC-0006 S6 R2: `audit_entry` is generated with `writes: false`, so the backend has no create / update / delete
		// route and nothing emitted may aim a request at one (the emitter reads the derived API surface).
		if (/'(POST|PATCH|DELETE)'/.test(emitted('api/audit-entry.ts'))) {
			throw new Error('api/audit-entry.ts emits a write request for an entity generated without writes');
		}
		if (/use(Create|Update|Delete)AuditEntry\b/.test(emitted('entities/audit-entry.ts') + emitted('entities/index.ts'))) {
			throw new Error('a write hook is re-exported for an entity generated without writes');
		}

		// TRPC-1: `notice` syncs and has no REST, so its client requests nothing and no full load names it.
		if (/'(GET|POST|PATCH|DELETE)'/.test(emitted('api/notice.ts'))) throw new Error('api/notice.ts requests a route the backend does not generate');
		if (!emitted('api/notice.ts').includes('notice has no list route: notice.generate.commands')) throw new Error('api/notice.ts should say which line removed its routes');
		if (/noticeApi/.test(emitted('store/resolvers.ts') + emitted('store/lookups.ts'))) throw new Error('the store loads notices over a route the backend does not generate');

		// 5. The one consumer-owned module the contract requires: the auth function. Not a stub of
		//    generated code — no template writes there (ADR-038).
		const consumerDir = path.join(tmpDir, 'consumer');
		fs.mkdirSync(consumerDir, { recursive: true });
		for (const f of fs.readdirSync(path.join(FIXTURES, 'consumer'))) {
			fs.copyFileSync(path.join(FIXTURES, 'consumer', f), path.join(consumerDir, f));
		}

		// The FE-REL type gate (see the header): consumer-shaped code asserting
		// what the emitted accessors are typed AS, not merely that they compile.
		const usageDir = path.join(tmpDir, 'usage');
		fs.mkdirSync(usageDir, { recursive: true });
		for (const f of fs.readdirSync(path.join(FIXTURES, 'usage'))) {
			fs.copyFileSync(path.join(FIXTURES, 'usage', f), path.join(usageDir, f));
		}

		fs.writeFileSync(
			path.join(tmpDir, 'tsconfig.frontend.json'),
			`${JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2022',
						module: 'ESNext',
						moduleResolution: 'Bundler',
						jsx: 'react-jsx',
						strict: true,
						skipLibCheck: true,
						noEmit: true,
						// The posture a real consumer app compiles under, and the one
						// charter I9 says a repo-side `typecheck` does not reproduce.
						noUncheckedIndexedAccess: true,
						baseUrl: '.',
						paths: {
							'@/lib/collections/auth': ['./consumer/auth'],
						},
					},
					include: [
						'apps/frontend/src/generated/**/*',
						'consumer/**/*',
						'usage/**/*',
					],
				},
				null,
				2,
			)}\n`,
		);

		// 6. Typecheck — scoped by LOCATION only (I9).
		log('running bunx tsc --noEmit -p tsconfig.frontend.json');
		const tsc = runSilent('bunx tsc --noEmit -p tsconfig.frontend.json', tmpDir);
		const errors = tscGateErrors({ code: tsc.code, output: tsc.out + tsc.err }, tmpDir);
		if (errors.length > 0) {
			for (const line of errors) console.error(line);
			logError(`${errors.length} typecheck errors in the emitted frontend tree`);
			exitCode = 1;
		} else {
			log('tsc OK (the emitted frontend tree compiles against the real install)');
		}

		// 7. Run what types can't show. Each file ends with one line that says what held.
		const runDir = path.join(tmpDir, 'run');
		fs.cpSync(path.join(FIXTURES, 'run'), runDir, { recursive: true });
		// A folder in `run/` holds what scripts share.
		const scripts = fs.readdirSync(runDir, { withFileTypes: true }).filter((entry) => entry.isFile());
		for (const file of scripts.map((entry) => entry.name).sort()) {
			log(`running run/${file}`);
			const ran = spawnSync('bun', ['--tsconfig-override=tsconfig.frontend.json', `run/${file}`], {
				cwd: tmpDir,
				encoding: 'utf-8',
				timeout: 60_000,
				env: { ...process.env, CODEGEN_ROOT: REPO_ROOT },
			});
			if (ran.status === 0) {
				log(ran.stdout.trim().split('\n').at(-1) ?? '');
			} else {
				console.error(`${ran.stdout}${ran.stderr}`);
				logError(`run/${file} fails over the emitted frontend (exit ${ran.status ?? ran.signal})`);
				exitCode = 1;
			}
		}
	} catch (err: unknown) {
		logError(err instanceof Error ? err.message : String(err));
		exitCode = 1;
	} finally {
		cleanup(tmpDir);
	}

	log(exitCode === 0 ? 'smoke-frontend PASS' : 'smoke-frontend FAIL');
	return exitCode;
}

process.exit(await main());
