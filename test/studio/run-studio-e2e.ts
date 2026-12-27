#!/usr/bin/env bun
/**
 * Studio end-to-end harness (STUDIO-0 §6, #698).
 *
 * Boots the real Studio server against a real demo project and drives the
 * owner's loop over HTTP — no mocks, no fixtures of the server's own output:
 *
 *   1. GET  /api/health                     server is up, pointed at the demo
 *   2. GET  /api/graph                      3 entities, 4 edges
 *  2b. GET  /api/surface                    contact's generated API, by exact value
 *  2c. GET  /api/access                     the demo's permissions and the scaffold's roles, by exact value
 *   3. GET  /api/files                      the demo's YAML is listed
 *   4. GET  /api/files/entities%2Fcontact.yaml
 *   5. PUT  same path, deliberate schema error  → 422 with the exact Zod issue
 *   6.      …and the file on disk is untouched
 *   7. PUT  same path, corrected               → 200
 *  7b. PUT  entities/account.yaml with an `api.includes` path that names no
 *           relation → GET /api/surface is 502 with the CLI's own message as
 *           its detail, the graph still loads; restored → the surface is back
 *   8. POST /api/relationships                 → preview only, nothing written
 *   9. PUT  /api/relationships                 → entities/contact_opportunity.yaml, a link entity
 *  9b. GET  /api/surface                      → the link is on it, with its two key finders
 *  10. POST /api/generate + GET /api/runs/:id/stream, consumed to `done`
 *  11.      the run's diff carries the new module
 *  12. GET  /api/graph                        → 4 entities, 6 edges: the link and its two ends
 *
 * Every expectation is named and exact — an entity count, a Zod issue path, a
 * file path, an edge's cardinality. Nothing here filters or pattern-matches
 * loosely, so a regression surfaces as a specific failed expectation rather
 * than a quiet pass (charter I9).
 *
 * What this harness does NOT prove: that the generated code compiles. The demo
 * project installs no peer dependencies and nothing runs `tsc` over it — that
 * is `just test-smoke`'s job, and duplicating it here would trade the seconds
 * this takes for the minutes that one does. This proves the Studio loop.
 *
 * Runs in a private TMPDIR by construction (#691): the CLI reaches hygen
 * through a bare `bunx`, whose cache is machine-wide, so two concurrent gates
 * can read each other's half-written cache. Setting TMPDIR here rather than
 * asking the caller to remember means `just test-studio` is parallel-safe
 * however it is invoked.
 *
 * KEEP_STUDIO_DIR=1 preserves the demo project for inspection.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

// A private TMPDIR must be in place before anything spawns the CLI, so this
// runs before the server import's side effects and before the demo is built.
const PRIVATE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-'));
process.env.TMPDIR = PRIVATE_TMP;

import { materializeDemoProject } from '../../src/studio/demo/materialize.js';
import { createStudioServer } from '../../src/studio/server/index.js';
import { grantEverything } from '../_grant-everything.js';
import type {
	DiffResponse,
	FileListResponse,
	FileReadResponse,
	FileValidationErrorResponse,
	GraphResponse,
	HealthResponse,
	RelationshipPreviewResponse,
	RelationshipRequest,
	RelationshipWriteResponse,
	RunEvent,
	RunStepName,
	AccessResponse,
	SurfaceResponse,
} from '../../src/studio/shared/api.js';

// ---------------------------------------------------------------------------
// Expectations — the demo project's exact shape, before and after.
// Sourced from the demo entity set (src/studio/demo/entities/), which declares
// account has_many {contacts, opportunities} and contact/opportunity each
// belongs_to account, with contact↔opportunity deliberately absent.
// ---------------------------------------------------------------------------

const DEMO_ENTITY_NAMES = ['account', 'contact', 'opportunity'];
const EXPECTED_EDGES_BEFORE = 4;
/** The link is an entity with two `belongs_to`: one card and two edges more. */
const EXPECTED_EDGES_AFTER = 6;

// These two move in lockstep with the demo entity set. #709 (adding a fourth
// entity so the demo can show a `role` edge — the one edge kind no real graph
// here confirms) derives an extra `belongs_to`, so it raises both by one. Change
// them together with the fixture, and read #709's constraint 3 first: the
// capability mixins resolve through `@shared/*`, which the demo's package
// runtime mode does not provide.

const CONTACT_YAML_PATH = 'entities/contact.yaml';
const LINK_YAML_PATH = 'entities/contact_opportunity.yaml';
const LINK_NAME = 'contact_opportunity';
/**
 * One of the files `entity new` emits for the link: the Drizzle table is the load-bearing one. Kebab-case in both
 * halves (NAME-2); the YAML above and the table (`contact_opportunities`) are snake, because neither is an emitted
 * file. If this assertion goes red, update the value: an exact path is the point of it.
 */
const LINK_MODULE_FILE = 'src/modules/contact-opportunities/contact-opportunity.entity.ts';

/** The deliberate error: `contact.title.type` is a string; `strng` is not a field type. */
const BAD_FIELD = 'title';
const BAD_TYPE = 'strng';
const EXPECTED_ISSUE_PATH = ['fields', BAD_FIELD, 'type'];
const EXPECTED_ISSUE_CODE = 'invalid_value';

const LINK_REQUEST: RelationshipRequest = {
	from: 'contact',
	to: 'opportunity',
	kind: 'many_to_many',
};

/**
 * The demo's generated API surface (STUDIO-2, ADR-046) — PLAN §14.2's A2 table,
 * asserted over HTTP. `contact` declares `queries: [{ by: [account_id] },
 * { by: [email], unique: true }]` and `belongs_to account`, so the first query
 * resolves to the same name as the FK finder and is shadowed by it.
 */
const CONTACT_EMITTED_REPOSITORY_METHODS = [
	'count',
	'findByAccountId',
	'findByEmail',
	'findById',
	'findByIds',
	'list',
];
const CONTACT_ROUTES = [
	'GET /contacts',
	'GET /contacts/:id',
	'POST /contacts',
	'PATCH /contacts/:id',
	'DELETE /contacts/:id',
];
const CONTACT_ACCOUNT_RELATION = 'contact.relationships.account';

/**
 * A real surface failure (STUDIO-2 §4, Doug's S2/E2): an `api.includes` path
 * that names no relation is a generation error, so `project surface` fails —
 * the canvas must not, and the API tab must show what the CLI said.
 */
const ACCOUNT_YAML_PATH = 'entities/account.yaml';
const INVALID_INCLUDES =
	'api:\n  includes:\n    find_by_id:\n      max_depth: 1\n      paths: [nonexistent]\n';
const SURFACE_FAILURE_STATUS = 502;
const SURFACE_FAILURE_ERROR = 'project surface failed';
/** The CLI's own words, from the relations emitter's allowlist compiler. */
const SURFACE_FAILURE_CLI_TEXT =
	"account.api.includes.find_by_id: 'nonexistent' names no relation at 'nonexistent'";

const GENERATE_STEPS: RunStepName[] = ['generate'];

/** A hung SSE stream must fail the gate, not hang the CI job. */
const STREAM_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Logging + assertions
// ---------------------------------------------------------------------------

const t0 = Date.now();
function elapsed(): string {
	return `[+${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`;
}
function log(msg: string): void {
	console.log(`${elapsed()} ${msg}`);
}
function step(msg: string): void {
	console.log(`${elapsed()} ── ${msg}`);
}

let checks = 0;

class ExpectationError extends Error {}

function pass(label: string): void {
	checks++;
	console.log(`${elapsed()}    ✓ ${label}`);
}

function assert(condition: boolean, label: string, detail: string): void {
	if (!condition) throw new ExpectationError(`${label}\n       ${detail}`);
	pass(label);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
	assert(
		actual === expected,
		label,
		`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
	);
}

function assertDeepEqual(actual: unknown, expected: unknown, label: string): void {
	assert(
		JSON.stringify(actual) === JSON.stringify(expected),
		label,
		`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
	);
}

function assertIncludes(haystack: string, needle: string, label: string): void {
	assert(
		haystack.includes(needle),
		label,
		`${JSON.stringify(needle)} not found in: ${JSON.stringify(haystack.slice(0, 400))}`,
	);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

let baseUrl = '';

/** Project-relative path → the `:path` segment the contract expects. */
function filePath(relative: string): string {
	return encodeURIComponent(relative);
}

interface Res<T> {
	status: number;
	body: T;
}

/**
 * Every request carries the server's own `Origin`, as a browser would.
 *
 * The server refuses a state-changing request whose `Origin` is present and
 * foreign (403), and allows one with no `Origin` at all — a non-browser client
 * cannot be the CSRF victim this defends against. Sending none would therefore
 * have exercised a different path than the UI does, and a regression that
 * refused same-origin writes would have left this harness green while the
 * Studio was broken in the browser.
 */
async function api<T>(
	method: string,
	route: string,
	body?: unknown,
	origin: string = baseUrl,
): Promise<Res<T>> {
	const headers: Record<string, string> = { origin };
	if (body !== undefined) headers['content-type'] = 'application/json';
	const response = await fetch(`${baseUrl}${route}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	let parsed: unknown;
	try {
		parsed = text.length === 0 ? undefined : JSON.parse(text);
	} catch {
		throw new ExpectationError(
			`${method} ${route} returned ${response.status} with a non-JSON body:\n       ${text.slice(0, 400)}`,
		);
	}
	return { status: response.status, body: parsed as T };
}

/** Same, but fails the gate unless the status matches — the common case. */
async function expectApi<T>(
	method: string,
	route: string,
	expectedStatus: number,
	body?: unknown,
): Promise<T> {
	const res = await api<T>(method, route, body);
	if (res.status !== expectedStatus) {
		throw new ExpectationError(
			`${method} ${route} expected HTTP ${expectedStatus}, got ${res.status}\n` +
				`       body: ${JSON.stringify(res.body).slice(0, 400)}`,
		);
	}
	return res.body;
}

/**
 * Consume an SSE run stream to its terminal `done` frame.
 *
 * The contract's end-of-stream signal is a frame with `type: 'done'`, not the
 * socket closing, so this reads until that frame arrives and never relies on a
 * quiet period to decide the run finished.
 */
async function consumeRunStream(runId: string): Promise<RunEvent[]> {
	const response = await fetch(`${baseUrl}/api/runs/${runId}/stream`);
	if (!response.ok || response.body === null) {
		throw new ExpectationError(
			`GET /api/runs/${runId}/stream failed: HTTP ${response.status}`,
		);
	}

	const events: RunEvent[] = [];
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let done = false;

	const deadline = setTimeout(() => {
		void reader.cancel();
	}, STREAM_TIMEOUT_MS);

	try {
		while (!done) {
			const chunk = await reader.read();
			if (chunk.done) break;
			buffer += decoder.decode(chunk.value, { stream: true });

			// SSE frames are separated by a blank line; each carries one `data:` line.
			let split = buffer.indexOf('\n\n');
			while (split !== -1) {
				const frame = buffer.slice(0, split);
				buffer = buffer.slice(split + 2);
				for (const line of frame.split('\n')) {
					if (!line.startsWith('data:')) continue;
					const event = JSON.parse(line.slice(5).trim()) as RunEvent;
					events.push(event);
					if (event.type === 'log') log(`       │ ${event.line}`);
					if (event.type === 'step') log(`       │ step ${event.name}: ${event.status}`);
					if (event.type === 'done') done = true;
				}
				split = buffer.indexOf('\n\n');
			}
		}
	} finally {
		clearTimeout(deadline);
		await reader.cancel().catch(() => {});
	}

	if (!done) {
		throw new ExpectationError(
			`run stream ended without a 'done' frame after ${events.length} events ` +
				`(timeout ${STREAM_TIMEOUT_MS}ms)`,
		);
	}
	return events;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
	const projectDir = path.join(PRIVATE_TMP, 'demo');
	log(`tmp dir: ${PRIVATE_TMP}`);

	step('materialize the demo project');
	materializeDemoProject({ targetDir: projectDir, git: true });
	log(`demo project: ${projectDir}`);

	const reads = (relative: string): string =>
		fs.readFileSync(path.join(projectDir, relative), 'utf-8');

	const server = await createStudioServer({ projectDir, port: 0 });
	baseUrl = server.url.replace(/\/$/, '');
	log(`studio server: ${baseUrl}`);

	try {
		// ── 1. health ────────────────────────────────────────────────────────
		step('GET /api/health');
		const health = await expectApi<HealthResponse>('GET', '/api/health', 200);
		assertEqual(health.ok, true, 'health.ok is true');
		// The server reports the project's REAL path (`realProjectDir`), so compare
		// against that: on macOS the private TMPDIR sits behind `/var` →
		// `/private/var`, and the unresolved spelling never matches (#750).
		assertEqual(
			health.projectDir,
			fs.realpathSync(projectDir),
			'health.projectDir is the demo project',
		);

		// ── 2. the graph before ──────────────────────────────────────────────
		step('GET /api/graph — the demo set, before');
		const before = await expectApi<GraphResponse>('GET', '/api/graph', 200);
		assertEqual(before.entities, DEMO_ENTITY_NAMES.length, 'graph reports 3 entities');
		assertDeepEqual(
			Object.keys(before.graph.entities).sort(),
			[...DEMO_ENTITY_NAMES].sort(),
			'graph entities are exactly account, contact, opportunity',
		);
		assertEqual(
			before.graph.edges.length,
			EXPECTED_EDGES_BEFORE,
			'graph has 4 edges (2 has_many + 2 belongs_to)',
		);
		assertEqual(
			before.graph.edges.filter((e) => e.from === 'contact' && e.to === 'opportunity')
				.length,
			0,
			'there is no contact → opportunity edge yet',
		);

		// ── 2b. the API surface before ───────────────────────────────────────
		step('GET /api/surface — the demo set, before');
		const surface = (await expectApi<SurfaceResponse>('GET', '/api/surface', 200)).surface;
		assertDeepEqual(
			Object.keys(surface.entities).sort(),
			[...DEMO_ENTITY_NAMES].sort(),
			'surface entities are exactly account, contact, opportunity',
		);
		const contactRepo = surface.entities.contact?.repository.methods ?? [];
		assertDeepEqual(
			contactRepo
				.filter((m) => m.emitted)
				.map((m) => m.name)
				.sort(),
			CONTACT_EMITTED_REPOSITORY_METHODS,
			'contact emits exactly count, findByAccountId, findByEmail, findById, findByIds, list',
		);
		const fkFinder = contactRepo.find((m) => m.name === 'findByAccountId');
		const fkOrigin = fkFinder?.origin.from === 'yaml' ? fkFinder.origin : undefined;
		assertEqual(
			fkOrigin?.at.path.join('.'),
			'relationships.account',
			'findByAccountId comes from relationships.account',
		);
		assertDeepEqual(
			fkOrigin?.shadows?.map((ref) => ref.path.join('.')),
			['queries.0'],
			'findByAccountId shadows exactly queries.0',
		);
		const byEmail = contactRepo.find((m) => m.name === 'findByEmail');
		const byEmailOrigin = byEmail?.origin.from === 'yaml' ? byEmail.origin : undefined;
		assertEqual(
			`${byEmailOrigin?.at.path.join('.')} ${byEmail?.unique} ${byEmail?.returns}`,
			'queries.1 true one',
			'findByEmail comes from queries.1, is unique, returns one',
		);
		assertDeepEqual(
			surface.entities.contact?.http.routes.map((r) => `${r.verb} ${r.path}`),
			CONTACT_ROUTES,
			'contact serves exactly the five CRUD routes',
		);
		const contactAccount = surface.relations.find((r) => r.id === CONTACT_ACCOUNT_RELATION);
		assertEqual(
			contactAccount?.inverseOf,
			'account.relationships.contacts',
			`${CONTACT_ACCOUNT_RELATION} is the inverse of account.relationships.contacts`,
		);
		assertDeepEqual(
			contactAccount?.generates.map((g) => `${g.entity}.${g.layer}.${g.method}`).sort(),
			['contact.repository.findByAccountId'],
			`${CONTACT_ACCOUNT_RELATION} generates exactly the FK finder (LAYER-1: no service accessor)`,
		);
		// LAYER-1: the inverse `has_many` generates no method, still names its YAML key, and no service method reaches
		// another entity.
		const accountContacts = surface.relations.find((r) => r.id === 'account.relationships.contacts');
		assertDeepEqual(accountContacts?.generates, [], 'account.relationships.contacts generates no method');
		assertDeepEqual(
			accountContacts?.declaredAt,
			{ doc: { kind: 'entity', name: 'account' }, path: ['relationships', 'contacts'] },
			'account.relationships.contacts names the YAML key that declares it',
		);
		assertDeepEqual(
			Object.values(surface.entities).flatMap((e) =>
				e.service.methods.filter((m) => m.delegatesTo && m.delegatesTo.entity !== e.entity).map((m) => `${e.entity}.${m.name}`),
			),
			[],
			'no service method delegates to another entity',
		);
		assertDeepEqual(surface.warnings, [], 'the surface has no warnings');
		assertDeepEqual(surface.unmodelled, [], 'the surface has nothing unmodelled');

		// ── 2c. who can do what ──────────────────────────────────────────────
		// The demo is `project init` plus three entities in no context. So the scaffold's roles are there, every
		// entity has its four permissions, granted by name: the scaffold's own grant covers the `work` context, which no demo
		// entity is in. A problem is named in the payload, not a failed request.
		step('GET /api/access — the demo set');
		const access = (await expectApi<AccessResponse>('GET', '/api/access', 200)).access;
		assertDeepEqual(
			access.catalog.permissions.map((p) => p.name),
			['account', 'contact', 'opportunity'].flatMap((e) => ['read', 'create', 'update', 'delete'].map((a) => `${e}.${a}`)),
			'the catalog is the four built-in permissions of account, contact and opportunity',
		);
		assertDeepEqual(
			access.table.roles.map((r) => [r.name, r.default, r.includes]),
			[
				['member', true, []],
				['admin', false, ['member']],
				['owner', false, ['admin']],
				['system', false, []],
			],
			"the roles are the scaffold's: member (the default), admin, owner, and system for the app's own work",
		);
		assertDeepEqual(
			access.table.ticks.map((t) => `${t.role} ${t.permission}`),
			['member', 'admin', 'owner', 'system'].flatMap((r) => access.catalog.permissions.map((p) => `${r} ${p.name}`)),
			'every role is granted every permission: the demo names its entities in the scaffold\'s grant set',
		);
		assertDeepEqual(
			access.issues.map((i) => `${i.severity} ${i.rule} ${i.at}`),
			['warning unused contexts.work'],
			"the scaffold's `work` context is reported as reaching nothing, and nothing else",
		);
		assertDeepEqual(
			access.table.contexts,
			[{ name: 'work', grantChildrenAutomatically: true, declared: true, entities: [] }],
			'the one context is the scaffold\'s `work`, with its flag on and no entity in it',
		);

		// ── 3. the file list ─────────────────────────────────────────────────
		step('GET /api/files');
		const files = await expectApi<FileListResponse>('GET', '/api/files', 200);
		const contactEntry = files.find((f) => f.path === CONTACT_YAML_PATH);
		assert(
			contactEntry !== undefined,
			`/api/files lists ${CONTACT_YAML_PATH}`,
			`listed paths: ${JSON.stringify(files.map((f) => f.path))}`,
		);
		assertEqual(contactEntry?.kind, 'entity', 'contact.yaml is kind "entity"');
		assertEqual(contactEntry?.name, 'contact', 'contact.yaml is named "contact"');

		// ── 4. read it ───────────────────────────────────────────────────────
		step(`GET /api/files/${CONTACT_YAML_PATH}`);
		const read = await expectApi<FileReadResponse>(
			'GET',
			`/api/files/${filePath(CONTACT_YAML_PATH)}`,
			200,
		);
		assertEqual(read.path, CONTACT_YAML_PATH, 'read echoes the project-relative path');
		assertEqual(
			read.content,
			reads(CONTACT_YAML_PATH),
			'read content matches the file on disk',
		);
		assertIncludes(read.content, `  ${BAD_FIELD}:`, `contact.yaml declares a ${BAD_FIELD} field`);

		// ── 5. write it back broken ──────────────────────────────────────────
		step(`PUT /api/files/${CONTACT_YAML_PATH} — deliberate schema error`);
		const broken = read.content.replace(
			new RegExp(`(  ${BAD_FIELD}:\\n    type: )string`),
			`$1${BAD_TYPE}`,
		);
		assert(
			broken !== read.content,
			`the harness actually corrupted ${BAD_FIELD}.type`,
			'the replacement did not match — the demo fixture shape changed',
		);
		const rejection = await expectApi<FileValidationErrorResponse>(
			'PUT',
			`/api/files/${filePath(CONTACT_YAML_PATH)}`,
			422,
			{ content: broken },
		);
		const issue = rejection.issues.find(
			(i) => JSON.stringify(i.path) === JSON.stringify(EXPECTED_ISSUE_PATH),
		);
		assert(
			issue !== undefined,
			`422 carries an issue at ${EXPECTED_ISSUE_PATH.join('.')}`,
			`issues: ${JSON.stringify(rejection.issues)}`,
		);
		assertEqual(issue?.code, EXPECTED_ISSUE_CODE, 'the issue code is invalid_value');
		assertIncludes(
			issue?.message ?? '',
			`received "${BAD_TYPE}"`,
			'the issue message names the rejected value',
		);

		// ── 6. …and nothing was written ──────────────────────────────────────
		assertEqual(
			reads(CONTACT_YAML_PATH),
			read.content,
			'the rejected write did not touch the file on disk',
		);

		// ── 6b. a write from a foreign origin is refused ─────────────────────
		// The same valid content that succeeds below must be refused when it
		// arrives with someone else's Origin, or a page on any site could drive
		// the owner's generator. Asserted here rather than only in the server's
		// unit tests because this proves the guard is wired into the running
		// server, ahead of every handler.
		step('PUT /api/files — foreign Origin is refused');
		const forged = await api(
			'PUT',
			`/api/files/${filePath(CONTACT_YAML_PATH)}`,
			{ content: read.content },
			'https://evil.example',
		);
		assertEqual(forged.status, 403, 'a cross-origin write is refused with 403');
		assertEqual(
			reads(CONTACT_YAML_PATH),
			read.content,
			'the refused cross-origin write did not touch the file on disk',
		);

		// ── 7. fix it ────────────────────────────────────────────────────────
		step(`PUT /api/files/${CONTACT_YAML_PATH} — corrected`);
		await expectApi('PUT', `/api/files/${filePath(CONTACT_YAML_PATH)}`, 200, {
			content: read.content,
		});
		assertEqual(
			reads(CONTACT_YAML_PATH),
			read.content,
			'the accepted write restored the valid YAML',
		);

		// ── 7b. the surface fails for real, then recovers ────────────────────
		// Through the server's own file route, as the YAML tab would write it:
		// the schema accepts the path (it is a string), and only the whole-set
		// derivation knows `account` has no `nonexistent` relation.
		step(`PUT /api/files/${ACCOUNT_YAML_PATH} — an include path that names no relation`);
		const accountYaml = reads(ACCOUNT_YAML_PATH);
		assert(
			!accountYaml.includes('\napi:'),
			'account.yaml declares no api: block yet',
			'the demo fixture shape changed — the appended block would be a duplicate key',
		);
		await expectApi('PUT', `/api/files/${filePath(ACCOUNT_YAML_PATH)}`, 200, {
			content: `${accountYaml}${INVALID_INCLUDES}`,
		});

		step('GET /api/surface — fails with the CLI\'s message');
		const failed = await api<{ error?: string; detail?: string }>('GET', '/api/surface');
		assertEqual(failed.status, SURFACE_FAILURE_STATUS, `the surface route answers ${SURFACE_FAILURE_STATUS}`);
		assertEqual(failed.body.error, SURFACE_FAILURE_ERROR, `its error is '${SURFACE_FAILURE_ERROR}'`);
		assertIncludes(
			failed.body.detail ?? '',
			SURFACE_FAILURE_CLI_TEXT,
			"its detail is the CLI's own message",
		);
		assert(
			!(failed.body.detail ?? '').trimStart().startsWith('{'),
			'the detail is the message, not the JSON envelope it came in',
			`detail: ${(failed.body.detail ?? '').slice(0, 200)}`,
		);
		const graphDuring = await expectApi<GraphResponse>('GET', '/api/graph', 200);
		assertEqual(
			graphDuring.graph.edges.length,
			EXPECTED_EDGES_BEFORE,
			'the graph still loads while the surface fails — the canvas is unaffected',
		);

		step(`PUT /api/files/${ACCOUNT_YAML_PATH} — restored`);
		await expectApi('PUT', `/api/files/${filePath(ACCOUNT_YAML_PATH)}`, 200, { content: accountYaml });
		assertEqual(reads(ACCOUNT_YAML_PATH), accountYaml, 'account.yaml is back to the demo fixture');
		const recovered = (await expectApi<SurfaceResponse>('GET', '/api/surface', 200)).surface;
		assertDeepEqual(
			Object.keys(recovered.entities).sort(),
			[...DEMO_ENTITY_NAMES].sort(),
			'the surface is back: exactly account, contact, opportunity',
		);

		// ── 8. preview the link ─────────────────────────────────────────────
		step('POST /api/relationships — preview, writes nothing');
		const preview = await expectApi<RelationshipPreviewResponse>(
			'POST',
			'/api/relationships',
			200,
			LINK_REQUEST,
		);
		assertDeepEqual(
			preview.preview.map((f) => f.path),
			[LINK_YAML_PATH],
			'preview is exactly one file, the link entity',
		);
		const previewed = parseYaml(preview.preview[0].content) as {
			entity?: { name?: string };
			relationships?: Record<string, { type?: string; target?: string }>;
			unique_indexes?: { fields?: string[]; natural_key?: boolean }[];
		};
		assertEqual(previewed.entity?.name, LINK_NAME, 'previewed YAML declares entity.name');
		assertDeepEqual(
			Object.values(previewed.relationships ?? {}).map((r) => `${r.type} ${r.target}`),
			['belongs_to contact', 'belongs_to opportunity'],
			'previewed YAML refers to both ends',
		);
		assertDeepEqual(
			previewed.unique_indexes?.map((u) => [u.fields, u.natural_key]),
			[[['contact_id', 'opportunity_id'], true]],
			'the pair is its natural key',
		);
		assertEqual(
			fs.existsSync(path.join(projectDir, LINK_YAML_PATH)),
			false,
			'the preview wrote nothing to disk',
		);

		// ── 9. write it ──────────────────────────────────────────────────────
		step('PUT /api/relationships — write');
		const written = await expectApi<RelationshipWriteResponse>(
			'PUT',
			'/api/relationships',
			200,
			LINK_REQUEST,
		);
		assertDeepEqual(
			written.written,
			[LINK_YAML_PATH],
			'the write reports exactly the link entity',
		);
		assertEqual(
			fs.existsSync(path.join(projectDir, LINK_YAML_PATH)),
			true,
			'the link entity is on disk',
		);

		// ── 9b. the API surface carries the link ─────────────────────────────
		// Its repository finders and its relations only: LAYER-1 takes the services' relation accessors away.
		step('GET /api/surface — the link is an entity on it');
		const surfaceAfter = (await expectApi<SurfaceResponse>('GET', '/api/surface', 200)).surface;
		assertDeepEqual(surfaceAfter.unmodelled, [], 'the surface has nothing unmodelled');
		assertDeepEqual(
			surfaceAfter.entities[LINK_NAME]?.repository.methods
				.map((m) => m.name)
				.filter((name) => name === 'findByContactId' || name === 'findByOpportunityId' || name === 'upsertByNaturalKey')
				.sort(),
			['findByContactId', 'findByOpportunityId', 'upsertByNaturalKey'],
			'the link has a finder per key and an upsert on its natural key',
		);
		assertDeepEqual(
			surfaceAfter.relations.map((r) => r.id).filter((id) => id.startsWith(`${LINK_NAME}.`)).sort(),
			[`${LINK_NAME}.relationships.contact`, `${LINK_NAME}.relationships.opportunity`],
			'and one relation per end',
		);

		// Its permissions are nobody's yet, and generating stops until they are somebody's (ACCESS-2c-1): grant them, as the message says.
		grantEverything(projectDir);

		// ── 10. generate ─────────────────────────────────────────────────────
		step('POST /api/generate + consume the run stream');
		// 202, not 200: the run is accepted and proceeds asynchronously — the
		// result arrives on the stream, not in this response.
		const run = await expectApi<{ runId: string }>('POST', '/api/generate', 202, {
			steps: GENERATE_STEPS,
		});
		assert(
			typeof run.runId === 'string' && run.runId.length > 0,
			'generate returns a runId',
			`got ${JSON.stringify(run.runId)}`,
		);
		const events = await consumeRunStream(run.runId);

		const doneEvent = events.find((e) => e.type === 'done');
		assert(doneEvent !== undefined, 'the run stream terminated with a done frame', 'no done frame');
		if (doneEvent?.type !== 'done') throw new ExpectationError('unreachable');
		assertEqual(doneEvent.ok, true, 'the run reports ok: true');

		// A step reports `running` first and its outcome last, so the terminal
		// status is the LAST frame for that step, not the first.
		const generateSteps = events.filter(
			(e): e is Extract<RunEvent, { type: 'step' }> =>
				e.type === 'step' && e.name === 'generate',
		);
		assert(
			generateSteps.length > 0,
			'the stream carried a step frame for "generate"',
			`events: ${JSON.stringify(events.map((e) => e.type))}`,
		);
		assertEqual(
			generateSteps[generateSteps.length - 1].status,
			'ok',
			'the generate step finished ok',
		);

		// ── 11. the diff carries the new module ──────────────────────────────
		step('the run diff');
		assertDiffContains(doneEvent.diff, LINK_YAML_PATH, 'the link entity');
		assertDiffContains(doneEvent.diff, LINK_MODULE_FILE, 'the generated Drizzle table');

		// ── 12. the graph after ──────────────────────────────────────────────
		step('GET /api/graph — the link and its two edges');
		const after = await expectApi<GraphResponse>('GET', '/api/graph', 200);
		assertEqual(after.entities, DEMO_ENTITY_NAMES.length + 1, '4 entities: the demo and the link');
		assertEqual(
			after.graph.edges.length,
			EXPECTED_EDGES_AFTER,
			'graph has 6 edges — the four from before plus one per end',
		);
		assertDeepEqual(
			after.graph.edges
				.filter((e) => e.from === LINK_NAME)
				.map((e) => `${e.relationship.type} ${e.to} ${e.relationship.foreignKey} ${e.cardinality}`),
			['belongs_to contact contact_id N:1', 'belongs_to opportunity opportunity_id N:1'],
			'the link refers to each end by its own key',
		);
		assertEqual(after.graph.entities[LINK_NAME]?.table, 'contact_opportunities', 'its table is named');

		console.log('');
		log(`PASS — ${checks} expectations held`);
		return 0;
	} finally {
		await server.close();
	}
}

function assertDiffContains(diff: DiffResponse, relative: string, label: string): void {
	const entry = diff.files.find((f) => f.path === relative);
	assert(
		entry !== undefined,
		`the diff includes ${label} (${relative})`,
		`diff paths: ${JSON.stringify(diff.files.map((f) => f.path))}`,
	);
	assert(
		(entry?.patch ?? '').length > 0,
		`${label} has a non-empty patch`,
		'patch was empty — untracked files need an all-added patch synthesized',
	);
}

const keep = process.env.KEEP_STUDIO_DIR === '1';

main()
	.then((code) => {
		if (keep) console.log(`\nKEEP_STUDIO_DIR=1 — demo project left at ${PRIVATE_TMP}`);
		else fs.rmSync(PRIVATE_TMP, { recursive: true, force: true });
		process.exit(code);
	})
	.catch((err) => {
		console.error('');
		if (err instanceof ExpectationError) {
			console.error(`${elapsed()} [FAIL] expectation did not hold:\n       ${err.message}`);
		} else {
			console.error(`${elapsed()} [FAIL] ${err instanceof Error ? err.stack : String(err)}`);
		}
		console.error(`${elapsed()} ${checks} expectations held before the failure`);
		console.error(`${elapsed()} demo project left at ${PRIVATE_TMP} for inspection`);
		process.exit(1);
	});
