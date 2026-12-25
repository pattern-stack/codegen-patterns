#!/usr/bin/env bun
/**
 * CFG-1 (#643) gate: run the generated `main.ts` and assert the boot-time
 * config values reached the running app.
 *
 * The app never parses `codegen.config.yaml`; the generator writes `openapi.*`
 * into `<generated>/app-config.ts`, which `main.ts`
 * imports. So the proof is the real entrypoint serving what the config
 * declared:
 *
 *   - the served document tags every operation and groups every tag once (OPENAPI-GROUPS); the fixtures, which
 *     name no context, are in `Other`;
 *   - `GET <openapi.path>-json` answers with `info.title` / `info.version` as
 *     configured (a non-default path, so the mount point is proven too);
 *   - `--expect-refusal`: an app with no sign-in bound exits 1 before it serves,
 *     saying what to bind (`assertSignIn`, ADR-043 §4). Only where `main.ts` has
 *     the check (package mode; `project upgrade-auth` writes it in a vendored one).
 *
 * Usage: verify-main.ts <tmpDir> <main.ts, project-relative> <openapi-json>
 *        [--expect-refusal]
 * `<openapi-json>` is `{ path, title, version }`. DATABASE_URL is stubbed as in
 * verify-boot.ts — pg.Pool never connects during boot.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { openApiGroupProblems } from './_openapi-groups';

function fail(msg: string): never {
	console.error(`[main-verify] FAIL: ${msg}`);
	process.exit(1);
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address() as net.AddressInfo;
			srv.close(() => resolve(port));
		});
	});
}

async function main(): Promise<void> {
	const [tmpDir, mainRel, openapiJson, ...flags] = process.argv.slice(2);
	if (!tmpDir || !mainRel || !openapiJson) {
		fail('usage: verify-main.ts <tmpDir> <main.ts> <openapi-json> [--expect-refusal]');
	}
	const openapi = JSON.parse(openapiJson) as { path: string; title: string; version: string };
	const expectRefusal = flags.includes('--expect-refusal');
	const port = await freePort();

	const child = spawn('bun', [mainRel], {
		cwd: tmpDir,
		env: {
			...process.env,
			PORT: String(port),
			DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://stub:stub@127.0.0.1:1/stub',
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let output = '';
	child.stdout.on('data', (d) => (output += d));
	child.stderr.on('data', (d) => (output += d));
	let exited: number | null = null;
	child.on('exit', (code) => (exited = code ?? -1));

	const stop = () => {
		if (exited === null) child.kill('SIGKILL');
	};
	try {
		const url = `http://127.0.0.1:${port}${openapi.path}-json`;
		const deadline = Date.now() + 90_000;
		let doc: { info?: { title?: string; version?: string } } | null = null;
		while (Date.now() < deadline) {
			if (exited !== null && expectRefusal) {
				if (exited !== 1 || !output.includes('nobody can sign in to this app')) fail(`expected a refusal to serve with no sign-in, and main.ts exited ${exited}:\n${output}`);
				console.log('[main-verify] OK — with no sign-in bound, main.ts refuses to serve');
				process.exit(0);
			}
			if (exited !== null) fail(`main.ts exited (${exited}) before serving:\n${output}`);
			try {
				const res = await fetch(url);
				if (res.ok) {
					doc = (await res.json()) as typeof doc;
					break;
				}
			} catch {
				// not listening yet
			}
			await new Promise((r) => setTimeout(r, 250));
		}
		if (expectRefusal) fail('main.ts serves an app nobody can sign in to');
		if (!doc) fail(`no answer from ${url} within 90s:\n${output}`);
		if (doc.info?.title !== openapi.title) fail(`info.title: expected '${openapi.title}', got '${doc.info?.title}'`);
		if (doc.info?.version !== openapi.version) {
			fail(`info.version: expected '${openapi.version}', got '${doc.info?.version}'`);
		}
		console.log(`[main-verify] OK — ${openapi.path}-json serves '${openapi.title}' ${openapi.version}`);

		// The junction smoke's three entities: its one caller.
		const problems = openApiGroupProblems(doc, { Other: ['accounts', 'contacts', 'opportunities'] });
		if (problems.length > 0) fail(`the document's groups:\n${problems.join('\n')}`);
		console.log('[main-verify] OK — every operation has a tag and every tag one group');
	} finally {
		stop();
	}
	process.exit(0);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
