#!/usr/bin/env bun
/**
 * Smoke test harness — end-to-end regression check for the consumer path.
 *
 * 1. Create a fresh tmp project.
 * 2. bun init + install pinned peer deps.
 * 3. Invoke `codegen project init --yes --with-tsconfig`.
 * 4. Copy canned smoke fixtures into entities/.
 * 5. Invoke `codegen entity new --all`.
 * 6. Run `bunx tsc --noEmit` and fail the script if it errors.
 * 7. Clean up, unless KEEP_SMOKE_DIR=1.
 *
 * The fixtures under test/smoke/fixtures/ exercise the regressions that
 * most dogfood incidents traced back to:
 *   - account.yaml has an enum field (PR #28 template escape).
 *   - contact.yaml has a belongs_to + query on the FK column (dogfood #9).
 *   - audit_entry.yaml (`api: false`) and sync_cursor.yaml
 *     (`api: { enabled: false }`) have no HTTP surface (#811): their module
 *     barrels must not export a controller that was never emitted.
 *
 * Fails loudly on the first error. Designed to complete in < 2 minutes on a
 * dev laptop; bun add cost dominates and is unavoidable unless we freeze a
 * pre-populated node_modules/ tarball (future optimization).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../_grant-everything';
import { composeSubsystemModules } from './_compose-subsystems';
import { tscGateErrors } from './_consumer-errors';
import { cli, installTarballs, TARBALL } from './_tarball';
import { assertTimestampColumns, collectTimezoneOptOuts, projectBehaviorsTimezone } from './_timestamp-columns';
import { DRIZZLE_KIT, DRIZZLE_ORM } from '../../src/config/drizzle-version';
import { runCommand } from './_run-command';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

// CGP-62: `--scenario` selects which fixture set the smoke generates against.
// `default` (no flag) preserves the historical behavior. `relationship`
// swaps in `test/smoke/fixtures/crm/` (account self-ref + cross-entity
// belongs_to + has_many, and the three link forms of PART-3) and runs `assertRelationshipEmission()` after
// entity generation to verify the backend relationship emission:
// FK columns + service composition, and the ABSENCE of the v1 Drizzle
// `relations()` const (DRZ-1, #583).
type Scenario = 'default' | 'relationship';

const SCENARIO: Scenario = ((): Scenario => {
	const idx = process.argv.indexOf('--scenario');
	if (idx === -1) return 'default';
	const value = process.argv[idx + 1];
	if (value !== 'default' && value !== 'relationship') {
		console.error(
			`Unknown --scenario: ${value}. Expected 'default' or 'relationship'.`,
		);
		process.exit(2);
	}
	return value;
})();

const FIXTURES_DIR =
	SCENARIO === 'relationship'
		? path.join(REPO_ROOT, 'test', 'smoke', 'fixtures', 'crm')
		: path.join(REPO_ROOT, 'test', 'smoke', 'fixtures');

/**
 * The default scenario also has the parity gate's synced family (HTTP-1): a child whose vendor columns are its base's and
 * whose reads have no `api.includes`, so its controller picks what it answers with no include to name. The Hono smoke
 * compiles the same two files.
 */
const PARITY_DIR = path.join(REPO_ROOT, 'test', 'smoke', 'fixtures-hono-parity');
const SYNCED_FAMILY = SCENARIO === 'default' ? ['message.yaml', 'letter.yaml'].map((f) => path.join(PARITY_DIR, f)) : [];

const KEEP = process.env.KEEP_SMOKE_DIR === '1';

// Pinned peer deps — version drift here would undermine the harness.
//
// drizzle-orm is pinned EXACTLY to the prerelease the repo's own devDeps
// pin (charter §8: prerelease pins are exact in harnesses). The generated
// project must compile against the same drizzle the runtime base classes
// were type-checked against — one identity, no range drift.
const RUNTIME_DEPS = [
	'@nestjs/common@10',
	'@nestjs/core@10',
	// OPENAPI-4: NestFactory.create(AppModule) needs a platform adapter.
	// Express is the default; the generated main.ts + smoke verify-openapi
	// both use it implicitly.
	'@nestjs/platform-express@10',
	'@nestjs/swagger@7',
	DRIZZLE_ORM,
	// SEM-4: the emitted semantic model (relationship scenario) imports its
	// types from the package — exact, like drizzle-orm, matching the repo's
	// devDependency. Without it: TS2307 in src/generated/semantic/*.ts.
	'@pattern-stack/query-surface@0.4.0',
	'reflect-metadata@0.2',
	'pg@8',
	'zod@4',
	// No `yaml`: the generated app never parses codegen.config.yaml — its boot
	// values are emitted into <generated>/app-config.ts (CFG-1). Leaving the
	// pin out proves it.
];
const DEV_DEPS = ['typescript@5', DRIZZLE_KIT, '@types/bun', '@types/pg@8'];

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const t0 = Date.now();
function elapsed(): string {
	const s = ((Date.now() - t0) / 1000).toFixed(1);
	return `[+${s.padStart(5)}s]`;
}
function log(msg: string): void {
	console.log(`${elapsed()} ${msg}`);
}
function logError(msg: string): void {
	console.error(`${elapsed()} [FAIL] ${msg}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function run(cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}): void {
	log(`$ ${cmd}`);
	runCommand(cmd, {
		cwd,
		stdio: 'inherit',
		env: { ...process.env, ...env },
	});
}

/** Every file under `dir`, relative path -> contents. */
function snapshotTree(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (d: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const abs = path.join(d, e.name);
			if (e.isDirectory()) walk(abs);
			else out.set(path.relative(dir, abs), fs.readFileSync(abs, 'utf8'));
		}
	};
	walk(dir);
	return out;
}

/** Every added, removed or changed path between two snapshots. */
function diffSnapshots(a: Map<string, string>, b: Map<string, string>): string[] {
	const diff: string[] = [];
	for (const [k, v] of a) {
		if (!b.has(k)) diff.push(`removed ${k}`);
		else if (b.get(k) !== v) diff.push(`changed ${k}`);
	}
	for (const k of b.keys()) if (!a.has(k)) diff.push(`added ${k}`);
	return diff.sort();
}

function runSilent(cmd: string, cwd: string): { code: number | null; out: string; err: string } {
	const parts = cmd.split(' ');
	const r = spawnSync(parts[0], parts.slice(1), { cwd, encoding: 'utf-8' });
	return {
		// `null` (killed / never started) is kept, never mapped to success (#688).
		code: r.status,
		out: r.stdout ?? '',
		err: r.stderr ?? '',
	};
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

// ---------------------------------------------------------------------------
// Relationship-scenario assertions (CGP-62)
// ---------------------------------------------------------------------------

function assertContains(haystack: string, needle: RegExp, source: string): void {
	if (!needle.test(haystack)) {
		throw new Error(
			`Smoke assertion failed (${source}): expected to match ${needle} in generated output.`,
		);
	}
}

function assertNotContains(haystack: string, needle: RegExp, source: string): void {
	if (needle.test(haystack)) {
		throw new Error(
			`Smoke assertion failed (${source}): did not expect to match ${needle} in generated output.`,
		);
	}
}

/**
 * DRZ-1 (#583) — assert an emitted entity file carries no v1 Drizzle
 * `relations()` surface: neither the const nor the `drizzle-orm` root import
 * that Drizzle 1.0 removes. The only drizzle-orm root import left is the
 * type-only `InferSelectModel`, with `sql` beside it where a choice field or a decimal has a CHECK.
 */
function assertNoV1Relations(source: string, label: string, { checks = false } = {}): void {
	// NB: `\w+Relations`, not `\bRelations` — the emitted name is
	// `<plural>Relations` (e.g. `accountsRelations`), so there is no word
	// boundary before the capital R and `\b` would never match.
	assertNotContains(
		source,
		/\w+Relations\s*=\s*relations\(/,
		`${label} must not emit a v1 relations() const (DRZ-1)`,
	);
	assertNotContains(
		source,
		/import\s*\{[^}]*\brelations\b[^}]*\}\s*from\s*'drizzle-orm'/,
		`${label} must not import relations from drizzle-orm (DRZ-1)`,
	);
	assertContains(
		source,
		checks ? /import \{ sql, type InferSelectModel \} from 'drizzle-orm';/ : /import \{ type InferSelectModel \} from 'drizzle-orm';/,
		`${label} drizzle-orm root import`,
	);
}

/**
 * Verify the backend relationship emission for the CRM fixture set.
 *
 * Layout: `backend/entity-locals.js` emits each entity at
 * `${srcRoot}/modules/${plural}/${name}.entity.ts`. The smoke project's
 * `srcRoot` is `<tmpDir>/src` (per `codegen project init --yes`).
 *
 * Coverage:
 *   - Self-ref `belongs_to`     → FK column with a self-referencing
 *                                 `.references()` (regression of `269ab3f`)
 *   - Cross-entity `belongs_to` → account FK column on contact + opportunity
 *   - **Absence of the two-query relation methods** (`contacts(accountId, opts)` on AccountService,
 *     `account(contactId)` on ContactService) and of the sibling repository behind them (LAYER-1):
 *     related rows come through the repository's typed `with`. Inverted from the CGP-358b presence checks.
 *   - Absence of `include?`, `With`, `findByIdWithRelations` (CGP-358 destructive cleanup)
 *   - **Absence of the v1 Drizzle `relations()` const and its `drizzle-orm`
 *     root import** (DRZ-1, #583). Drizzle 1.0 removes the v1 API. These
 *     assertions were the CGP-62/CGP-358b presence checks, inverted rather than
 *     deleted so the harness still names the contract.
 *   - **Presence of the v2 `defineRelations()` manifest** and its wiring into
 *     the emitted `database.module.ts` (REL-1, #586) — the slot DRZ-1 left
 *     empty, now filled. The whole project type-checks after this function
 *     returns, so these assertions pin the SHAPE while `tsc` proves it compiles.
 */
/**
 * SEM-2 — assert the emitted semantic model (`src/generated/semantic/`).
 *
 * The consumer `tsc` pass already proves the tree COMPILES against the real
 * schema barrel under the consumer tsconfig, which is the gate that matters.
 * These assertions pin that it is not vacuously correct: the tags survived, the
 * catalog carries composites and no atomic entries (it calls the package's
 * `measuresFromRegistry` for those, #734), and the table identifiers
 * are the ones the barrel actually exports.
 */
function assertSemanticEmission(tmpDir: string): void {
	const dir = path.join(tmpDir, 'src/generated/semantic');
	for (const file of ['model.ts', 'index.ts']) {
		if (!fs.existsSync(path.join(dir, file))) {
			throw new Error(`semantic model: expected ${file} in src/generated/semantic`);
		}
	}

	const model = fs.readFileSync(path.join(dir, 'model.ts'), 'utf8');

	// Tables come from the generated schema barrel, by the barrel's own export
	// names — the registry-resolved plural, never a re-pluralized string.
	assertContains(model, /opportunity: schema\.opportunities,/, 'semantic tables → schema.opportunities');
	assertContains(model, /account: schema\.accounts,/, 'semantic tables → schema.accounts');

	// Both catalog key shapes: `aggs:` → field.agg, single `agg:` → bare field.
	assertContains(
		model,
		/amount: \{ type: 'number', role: 'measure', aggs: \['sum', 'avg', 'min', 'max'\], additivity: 'additive'/,
		'opportunity.amount measure tags (SEM-3: the additive money measure)',
	);
	assertContains(
		model,
		/health_score: \{ type: 'number', role: 'measure', agg: 'avg', additivity: 'non'/,
		'account.health_score measure tags',
	);
	// SEM-3: the fan-out-trap query groups by `account.name`, which is only
	// groupable when tagged — untagged, the engine refuses it.
	assertContains(
		model,
		/name: \{ type: 'string', role: 'dimension', column: 'name' \}/,
		'account.name tagged as a dimension (the fan-out group key)',
	);
	// SEM-3: the non-additive percentage — a rate is never summable, and that is
	// not inferable from `decimal`.
	assertContains(
		model,
		/win_probability: \{ type: 'number', role: 'measure', agg: 'avg', additivity: 'non'/,
		'opportunity.win_probability (SEM-3: the non-additive percentage)',
	);
	// SEM-3: behavior-contributed columns reach the model as dimensions. Both
	// CRM fixtures declare `behaviors: [timestamps]` and neither lists these in
	// `fields:` — without the expansion they were absent and ungroupable.
	assertContains(
		model,
		/created_at: \{ type: 'datetime', role: 'dimension', column: 'created_at' \}/,
		'behavior-contributed created_at as a dimension (SEM-3)',
	);

	// The time axis and a declared value domain.
	assertContains(model, /closed_at: \{ type: 'datetime', role: 'dimension', time: true/, 'time axis');
	assertContains(model, /hasDeclaredDomain: true/, 'enum dimension declared domain');

	// Relationships, keyed by the YAML name.
	assertContains(
		model,
		/parent_account: \{ kind: 'belongs_to', target: 'account', fk: 'parent_account_id' \}/,
		'self-ref belongs_to descriptor',
	);
	assertContains(
		model,
		/contacts: \{ kind: 'has_many', target: 'contact', fk: 'account_id' \}/,
		'has_many descriptor',
	);

	// Composites present, atomic entries absent — the package derives those,
	// and the catalog CALLS it (#734); `tsc` then proves the value import
	// resolves against the installed package.
	assertContains(model, /win_rate: \{ kind: 'ratio'/, 'ratio metric');
	assertContains(model, /pipeline_gap: \{ kind: 'derived'/, 'derived metric');
	assertNotContains(model, /kind: 'atomic'/, 'semantic model must not emit atomic catalog entries');
	assertContains(
		model,
		/const catalog: MeasureCatalog = \{ \.\.\.measuresFromRegistry\(analytics\), \.\.\.composites \};/,
		'catalog = measuresFromRegistry(analytics) + composites (#734)',
	);

	// The model is a function, so importing it cannot run before the barrel is up.
	assertContains(
		model,
		/export function buildAggregateModel\(\): AggregateModel/,
		'buildAggregateModel export',
	);
}

/**
 * #811 — an `api: false` entity emits no controller, so its module barrel must
 * not export one. `tsc` proves the barrel compiles; this proves it compiles for
 * the right reason (no controller file, `controllers: []`), and a positive
 * control proves the guard did not drop the export for every entity. Every
 * read throws ENOENT on a wrong path, so it cannot pass silently.
 */
function assertApiFalseEmission(tmpDir: string): void {
	const mod = (rel: string): string => path.join(tmpDir, 'src', 'modules', rel);
	const reads = (rel: string): string => fs.readFileSync(mod(rel), 'utf8');

	for (const [dir, form] of [
		['audit-entries', 'api: false'],
		['sync-cursors', 'api: { enabled: false }'],
	] as const) {
		assertNotContains(reads(`${dir}/index.ts`), /\.controller'/, `${dir}/index.ts (${form}) controller export`);
		assertContains(reads(`${dir}/${dir}.module.ts`), /controllers: \[\]/, `${dir}.module.ts (${form}) controllers`);
	}
	for (const rel of [
		'audit-entries/audit-entry.controller.ts',
		'audit-entries/audit-entry-search.controller.ts',
		'sync-cursors/sync-cursor.controller.ts',
	]) {
		if (fs.existsSync(mod(rel))) {
			throw new Error(`api:false entity must not emit ${rel} (ADR-043 §6, #811)`);
		}
	}
	// The search-controller absence above only means something if the `search`
	// query resolved: the use case is emitted for audit_entry, and an entity with
	// an API still gets its search controller.
	const auditUseCases = fs.readdirSync(mod('audit-entries/use-cases'));
	if (!auditUseCases.some((f) => /search/.test(f))) {
		throw new Error('audit_entry search use case missing: the search-controller absence check would be vacuous (#811)');
	}
	if (!fs.existsSync(mod('accounts/account-search.controller.ts'))) {
		throw new Error('accounts/account-search.controller.ts missing (positive control)');
	}
	// Positive control: an entity with an API still exports its controller.
	assertContains(
		reads('accounts/index.ts'),
		/export \{ AccountController \} from '\.\/account\.controller';/,
		'accounts/index.ts controller export (positive control)',
	);
	if (!fs.existsSync(mod('accounts/account.controller.ts'))) {
		throw new Error('accounts/account.controller.ts missing (positive control)');
	}
}

/**
 * #511 — a field's `unique: true` emits a unique index (per tenant under
 * `tenant_scoped`). `tsc` passes vacuously when nothing is emitted, so this
 * content assertion is what makes the smoke able to fail on its subject.
 */
function assertFieldUniqueEmission(tmpDir: string): void {
	const reads = (rel: string): string =>
		fs.readFileSync(path.join(tmpDir, 'src', rel), 'utf8');

	const canonical = reads('modules/canonical-fields/canonical-field.entity.ts');
	assertContains(
		canonical,
		/uniqueIndex\('canonical_fields_name_uniq'\)\.on\(tCols\.name\)/,
		'canonical_field.name unique: true -> uniqueIndex (#511)',
	);

	const fieldConfig = reads('modules/field-configs/field-config.entity.ts');
	assertContains(
		fieldConfig,
		/uniqueIndex\('field_configs_field_definition_id_uniq'\)\.on\(tCols\.fieldDefinitionId\)/,
		'field_config.field_definition_id unique FK -> uniqueIndex (#511)',
	);
	assertNotContains(
		fieldConfig,
		/index\('field_configs_field_definition_id_idx'\)/,
		'field_config unique + index on a non-tenant FK drops the plain index (#511)',
	);

	const tenantNote = reads('modules/tenant-notes/tenant-note.entity.ts');
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_tenant_id_slug_uniq'\)\.on\(tCols\.tenantId, tCols\.slug, tCols\.userId\)\.where\(sql`\$\{tCols\.deletedAt\} IS NULL`\)/,
		"tenant_note.slug unique -> one per tenant and person among the notes that aren't deleted (#511, UNIQUE-1)",
	);
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_slug_uniq'\)\.on\(tCols\.slug, tCols\.userId\)\.where\(sql`\(\$\{tCols\.deletedAt\} IS NULL\) AND \$\{tCols\.tenantId\} IS NULL`\)/,
		'tenant_note.slug unique covers the rows with no tenant too (IDENT-1, UNIQUE-1)',
	);
	assertContains(
		tenantNote,
		/index\('tenant_notes_slug_idx'\)/,
		'tenant_note keeps the plain slug index under tenant_scoped (#511)',
	);
	assertNotContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_slug_uniq'\)\.on\([^)]*\)(?!\.where\()/,
		'tenant_note must not emit a bare global unique (#511)',
	);
}

function assertUniqueIndexShapes(tmpDir: string): void {
	const reads = (rel: string): string =>
		fs.readFileSync(path.join(tmpDir, 'src', rel), 'utf8');

	const account = reads('modules/accounts/account.entity.ts');
	assertContains(
		account,
		/uniqueIndex\('accounts_live_name_uniq'\)\.on\(tCols\.name\)\.where\(sql`\$\{tCols\.status\} <> 'archived'`\)/,
		'account partial unique -> uniqueIndex().where(sql) (#784)',
	);
	assertContains(
		account,
		/import { sql, type InferSelectModel } from 'drizzle-orm';/,
		'account imports sql beside InferSelectModel (#784)',
	);

	const contact = reads('modules/contacts/contact.entity.ts');
	assertContains(
		contact,
		/unique\('contacts_account_id_email_uniq'\)\.on\(tCols\.accountId, tCols\.email\)\.nullsNotDistinct\(\)/,
		'contact nulls_not_distinct -> unique().nullsNotDistinct() (#784)',
	);

	const tenantNote = reads('modules/tenant-notes/tenant-note.entity.ts');
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_tenant_id_title_slug_uniq'\)\.on\(tCols\.tenantId, tCols\.title, tCols\.slug\)\.where\(sql`\$\{tCols\.deletedAt\} IS NULL`\)/,
		'tenant_note composite unique with `user: false` is one for all people of the tenant, among live rows (#784, UNIQUE-1)',
	);
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_title_slug_uniq'\)\.on\(tCols\.title, tCols\.slug\)\.where\(sql`\(\$\{tCols\.deletedAt\} IS NULL\) AND \$\{tCols\.tenantId\} IS NULL`\)/,
		'tenant_note composite unique covers the live rows with no tenant too (IDENT-1, UNIQUE-1)',
	);
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_tenant_id_owner_workspace_id_uniq'\)\.on\(tCols\.tenantId, tCols\.ownerWorkspaceId, tCols\.userId\)\.where\(sql`\$\{tCols\.deletedAt\} IS NULL`\)/,
		'tenant_note nulls_not_distinct: false opt-out -> one index, over the live rows (#784, UNIQUE-1)',
	);
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_live_title_uniq'\)\.on\(tCols\.tenantId, tCols\.title, tCols\.userId\)\.where\(sql`\$\{tCols\.deletedAt\} IS NULL`\)/,
		'tenant_note tenant partial -> uniqueIndex().where(sql) (#784)',
	);
	assertContains(
		tenantNote,
		/uniqueIndex\('tenant_notes_live_title_uniq_no_tenant'\)\.on\(tCols\.title, tCols\.userId\)\.where\(sql`\(\$\{tCols\.deletedAt\} IS NULL\) AND \$\{tCols\.tenantId\} IS NULL`\)/,
		'tenant_note tenant partial covers the rows with no tenant too (IDENT-1)',
	);
}

/**
 * RFC-0006 §4.2 (#875 S4): a family whose base declares no `natural_key:` (parcel / crate). Neither class has an
 * `upsertByNaturalKey` — the child had one that called a base method that does not exist — and the child still
 * writes the pair. `tsc` over the generated tree proves the shape compiles; this proves what was emitted.
 */
function assertFamilyWithoutNaturalKey(tmpDir: string): void {
	const reads = (rel: string) => fs.readFileSync(path.join(tmpDir, 'src', rel), 'utf8');
	for (const file of ['parcels/parcel.repository.ts', 'parcels/parcel.service.ts', 'crates/crate.repository.ts', 'crates/crate.service.ts']) {
		assertNotContains(reads(`modules/${file}`), /upsertByNaturalKey/, `${file} has no upsert (the base declares no natural key)`);
	}
	assertContains(reads('modules/crates/crate.repository.ts'), /override async create\(/, 'crate repository overrides create (the pair write)');
}

/**
 * #791 — a configurable tenancy column, through the real CLI. The project
 * default is `organization_id` (step 4.6); org_task.yaml declares that field, so
 * `tenant_scoped: true` ADOPTS it; tenant_note.yaml overrides back to
 * `tenant_id`. `tsc` proves both compile; these prove what was emitted, so a
 * dropped `tenancy.column` read (prompt.js, or the manifest's loader) cannot
 * pass by compiling the default shape.
 */
function assertTenancyColumnEmission(tmpDir: string): void {
	const reads = (rel: string) => fs.readFileSync(path.join(tmpDir, 'src', rel), 'utf8');
	const entity = reads('modules/org-tasks/org-task.entity.ts');
	const columns = entity.match(/organizationId:/g) ?? [];
	if (columns.length !== 1) {
		throw new Error(`org-task.entity.ts declares organizationId ${columns.length} times; expected 1 (adopted)`);
	}
	assertContains(entity, /organizationId: uuid\('organization_id'\)\.notNull\(\),/, 'org_task adopts its NOT NULL organization_id field');
	assertNotContains(entity, /tenant_id|tenantId/, 'org_task emits no tenant_id column when it adopts organization_id');
	assertContains(entity, /index\('org_tasks_organization_id_idx'\)\.on\(tCols\.organizationId, tCols\.createdAt, tCols\.id\)/, 'org_task indexes the adopted tenant column, in the order of its list');
	assertContains(
		entity,
		/unique\('org_tasks_organization_id_slug_uniq'\)\.on\(tCols\.organizationId, tCols\.slug\)\.nullsNotDistinct\(\)/,
		'org_task slug is unique per organization',
	);
	assertContains(
		reads('modules/org-tasks/org-task.repository.ts'),
		/tenantScoped: true,\n\s+tenantColumn: 'organizationId',/,
		'org_task BehaviorConfig names its tenant column',
	);
	assertNotContains(
		reads('modules/org-tasks/dto/create-org-task.dto.ts'),
		/organizationId/,
		'CreateOrgTaskDto leaves the tenant column to the repository',
	);
	// pattern: Integrated + an adopted column (org_lead.yaml): the external-id
	// unique and the generated conflict target both lead with the adopted column.
	const lead = reads('modules/org-leads/org-lead.entity.ts');
	assertContains(lead, /organizationId: uuid\('organization_id'\)\.notNull\(\),/, 'org_lead adopts its organization_id field');
	assertNotContains(lead, /tenant_id|tenantId/, 'org_lead emits no tenant_id column');
	assertContains(
		lead,
		/uniqueIndex\('uq_org_leads_tenant_provider_external_id'\)\.on\(tCols\.organizationId, tCols\.provider, tCols\.externalId\)/,
		'org_lead external-id unique is per organization, and rows with no identity never collide (IDENT-1)',
	);
	assertNotContains(
		lead,
		/uq_org_leads_provider_external_id/,
		'org_lead has a NOT NULL tenant column, so no index for the rows with no tenant (IDENT-1)',
	);
	assertContains(
		reads('modules/org-leads/org-lead.repository.ts'),
		/conflictTarget: \['organizationId', 'provider', 'externalId'\]/,
		'org_lead conflict target names the adopted column',
	);
	assertContains(
		reads('modules/tenant-notes/tenant-note.entity.ts'),
		/tenantId: uuid\('tenant_id'\),/,
		'tenant_note overrides the project default back to tenant_id',
	);
	const manifest = reads('generated/relations.ts');
	assertContains(
		manifest,
		/const ORG_TASKS_SCOPE = tableScope\(schema\.org_tasks, \{ tenantScoped: true, tenantColumn: 'organizationId', softDelete: false, userTracking: false \}\);/,
		'the manifest scopes hops into org_tasks on organization_id',
	);
	assertContains(
		manifest,
		/parentTask: r\.one\.org_tasks\(\{[^\n]*hopScope\(t, ORG_TASKS_SCOPE, 'org_tasks\.parentTask'\)/,
		'the org_task self-hop carries the organization_id scope',
	);
}

function assertRelationshipEmission(tmpDir: string): void {
	const reads = (rel: string): string =>
		fs.readFileSync(path.join(tmpDir, 'src', rel), 'utf8');

	// ── account.entity.ts ───────────────────────────────────────────────────
	const accountSchema = reads('modules/accounts/account.entity.ts');
	// Self-ref belongs_to still drives a self-referencing FK column.
	assertContains(
		accountSchema,
		/parentAccountId:\s*uuid\('parent_account_id'\)[^\n]*?\.references\(\(\): AnyPgColumn => accounts\.id/,
		'accounts.entity.ts self-ref belongs_to FK column',
	);
	// DRZ-1 (#583): no v1 relations() const, no drizzle-orm root `relations` import.
	assertNoV1Relations(accountSchema, 'accounts.entity.ts', { checks: true });
	// has_many contributes no entity-file emission, and (LAYER-1) no service method either.
	assertNotContains(
		accountSchema,
		/\bmany\(/,
		'accounts.entity.ts must not emit many() (DRZ-1)',
	);

	// ── account.service.ts ──────────────────────────────────────────────────
	const accountService = reads('modules/accounts/account.service.ts');
	// LAYER-1: no two-query relation method for has_many contacts, and no sibling repository.
	assertNotContains(
		accountService,
		/\bcontacts\(|ContactRepository/,
		'accounts.service.ts must not carry a contacts() relation method or take ContactRepository (LAYER-1)',
	);
	// The harness reads the real service: the class it does take is its own repository.
	assertContains(
		accountService,
		/protected override readonly repository: AccountRepository,\n\s*\) \{/,
		'accounts.service.ts constructor takes its own repository only',
	);
	// No eager-load shape
	assertNotContains(
		accountService,
		/AccountsWith|findByIdWithRelations|include\?:/,
		'accounts.service.ts must not reference eager-load shape',
	);

	// ── contact.entity.ts ───────────────────────────────────────────────────
	const contactSchema = reads('modules/contacts/contact.entity.ts');
	assertContains(
		contactSchema,
		/accountId:\s*uuid\('account_id'\)[^\n]*?\.references\(\(\): AnyPgColumn => accounts\.id/,
		'contacts.entity.ts belongs_to account FK column',
	);
	assertNoV1Relations(contactSchema, 'contacts.entity.ts');

	// ── contact.service.ts ──────────────────────────────────────────────────
	const contactService = reads('modules/contacts/contact.service.ts');
	// LAYER-1: no two-query relation method for belongs_to account, and no sibling repository.
	assertNotContains(
		contactService,
		/async account\(|AccountRepository/,
		'contacts.service.ts must not carry an account() relation method or take AccountRepository (LAYER-1)',
	);
	// What a caller uses instead: the repository's typed `with` (READ-1), which the contact repository has.
	assertContains(
		reads('modules/contacts/contact.repository.ts'),
		/export type ContactInclude\b/,
		'contacts.repository.ts typed include (the replacement for the relation method)',
	);

	// ── opportunity.entity.ts ───────────────────────────────────────────────
	const opportunitySchema = reads('modules/opportunities/opportunity.entity.ts');
	assertContains(
		opportunitySchema,
		/accountId:\s*uuid\('account_id'\)[^\n]*?\.references\(\(\): AnyPgColumn => accounts\.id/,
		'opportunities.entity.ts belongs_to account FK column',
	);
	assertNoV1Relations(opportunitySchema, 'opportunities.entity.ts', { checks: true });

	// ── generated/relations.ts — the v2 manifest (REL-1, #586) ──────────────
	const manifest = reads('generated/relations.ts');
	assertContains(
		manifest,
		/import \{ defineRelations \} from 'drizzle-orm';/,
		'generated/relations.ts imports defineRelations',
	);
	assertContains(
		manifest,
		/import \* as schema from '\.\/entities-schema';/,
		"generated/relations.ts builds over the entities' schema barrel",
	);
	// Self-ref one(), keyed by the YAML relationship name, nullable FK ⇒ optional.
	// `account` declares soft_delete + user_tracking, so every hop INTO accounts
	// also carries the REL-2 per-hop predicate.
	assertContains(
		manifest,
		/parentAccount: r\.one\.accounts\(\{ from: r\.accounts\.parentAccountId, to: r\.accounts\.id, optional: true, where: \{ RAW: \(t\) => hopScope\(t, ACCOUNTS_SCOPE, 'accounts\.parentAccount'\) \} \}\)/,
		'generated/relations.ts self-referential belongs_to, scoped per hop',
	);
	// Both has_many inverses: the declared foreign_key lives on the TARGET table.
	// contact/opportunity declare no scope, so those hops carry no `where` —
	// the manifest does not grow for targets that are not scoped (REL-2 §3.1).
	assertContains(
		manifest,
		/contacts: r\.many\.contacts\(\{ from: r\.accounts\.id, to: r\.contacts\.accountId \}\)/,
		'generated/relations.ts account has_many contacts',
	);
	assertContains(
		manifest,
		/opportunities: r\.many\.opportunities\(\{ from: r\.accounts\.id, to: r\.opportunities\.accountId \}\)/,
		'generated/relations.ts account has_many opportunities',
	);
	// Required FK, but the target soft-deletes, so the hop can drop it and the include
	// is nullable (#850). Target IS scoped ⇒ hop predicate.
	assertContains(
		manifest,
		/account: r\.one\.accounts\(\{ from: r\.contacts\.accountId, to: r\.accounts\.id, optional: true, where: \{ RAW: \(t\) => hopScope\(t, ACCOUNTS_SCOPE, 'contacts\.account'\) \} \}\)/,
		'generated/relations.ts contact belongs_to account, scoped per hop, optional (soft-delete target)',
	);
	// ── REL-2 (#587): the per-hop scope predicate + the typed-include helpers ──
	assertContains(
		manifest,
		/import \{ hopScope, scopeSql, tableScope, UNSCOPED, type ScopeConfig, type LinkEnd \} from '@shared\/base-classes\/scope-filters';/,
		'generated/relations.ts imports the hop predicate (and tableScope / UNSCOPED, for SCOPES) from the runtime',
	);
	assertContains(
		manifest,
		/export const ACCOUNTS_SCOPE = tableScope\(schema\.accounts, \{ tenantScoped: false, softDelete: true, userTracking: true \}\);/,
		"generated/relations.ts EXPORTS accounts' declared scope as a constant (READ-1 #843)",
	);
	// READ-1 (#843): every entity table's root scope, unscoped ones named explicitly.
	assertContains(
		manifest,
		/export const SCOPES = \{\n\taccounts: ACCOUNTS_SCOPE,\n\tcontact_links: tableScope\(schema\.contact_links, UNSCOPED\),\n\tcontacts: tableScope\(schema\.contacts, UNSCOPED\),\n\temployments: tableScope\(schema\.employments, UNSCOPED\),\n\topportunities: tableScope\(schema\.opportunities, UNSCOPED\),\n\topportunity_contacts: tableScope\(schema\.opportunity_contacts, UNSCOPED\),\n\torganizations: ORGANIZATIONS_SCOPE,\n\tperson_organizations: PERSON_ORGANIZATIONS_SCOPE,\n\tpersons: PERSONS_SCOPE,\n\} as const satisfies/,
		'generated/relations.ts exports SCOPES over every entity table',
	);
	// EVERY relation whose target is scoped carries a `where`. A relation that
	// lost its predicate is the regression this catches.
	{
		const hops = manifest
			.split('\n')
			.filter((line) => /r\.(?:one|many)\.accounts\(\{/.test(line));
		if (hops.length === 0) {
			throw new Error('generated/relations.ts has no relation targeting accounts to check');
		}
		for (const hop of hops) {
			if (!hop.includes('hopScope(t, ACCOUNTS_SCOPE')) {
				throw new Error(
					`generated/relations.ts hop into the scoped accounts table carries no predicate: ${hop.trim()}`,
				);
			}
		}
	}
	assertContains(
		manifest,
		/export type IncludeOf<TTable extends keyof Relations>/,
		'generated/relations.ts exports the IncludeOf helper (REL-2 §2.3)',
	);
	assertContains(
		manifest,
		/export type ResultOf</,
		'generated/relations.ts exports the ResultOf helper (REL-2 §2.3)',
	);

	// ── generated/api-includes.ts — the HTTP allowlist (REL-2 §5) ───────────
	const apiIncludes = reads('generated/api-includes.ts');
	assertContains(
		apiIncludes,
		/export const ACCOUNTS_API_INCLUDES = \{/,
		'generated/api-includes.ts emits the account allowlist',
	);
	// The whole map, as data. Four paths come from three declarations: `opportunities.account` is a depth-2 path and allows
	// its prefix `opportunities`; the YAML's `parent_account` is keyed by the relation key (#742); `list` holds `contacts`
	// alone. At every hop stand the columns that entity's own answer holds (HTTP-1), so the two it keeps back,
	// `provider` and `providerMetadata`, are in none.
	{
		const shown = (...props: string[]) => ({
			columns: Object.fromEntries(['id', 'externalId', 'createdAt', 'updatedAt', ...props].map((prop) => [prop, true])),
		});
		const account = shown('name', 'parentAccountId', 'healthScore', 'userId', 'deletedAt');
		const contacts = shown('accountId', 'firstName', 'lastName', 'email');
		const opportunities = shown('accountId', 'name', 'amount', 'wonAmount', 'winProbability', 'stage', 'closedAt');
		const expected = {
			find_by_id: {
				contacts: { contacts },
				opportunities: { opportunities },
				'opportunities.account': { opportunities: { ...opportunities, with: { account } } },
				parentAccount: { parentAccount: account },
			},
			list: { contacts: { contacts } },
		};
		const literal = /export const ACCOUNTS_API_INCLUDES = (\{[\s\S]*?\n\}) as const satisfies/.exec(apiIncludes)?.[1];
		const emitted: unknown = new Function(`return (${literal});`)();
		if (!Bun.deepEquals(emitted, expected, true)) {
			throw new Error(
				`generated/api-includes.ts: the account allowlist is not the one its YAML declares.\nexpected ${JSON.stringify(expected, null, 2)}\nemitted ${literal}`,
			);
		}
		// The two are columns of all three tables, so leaving them out above says something.
		for (const file of ['accounts/account', 'contacts/contact', 'opportunities/opportunity']) {
			for (const prop of ['provider', 'providerMetadata']) {
				assertContains(reads(`modules/${file}.entity.ts`), new RegExp(`^\\s+${prop}: `, 'm'), `${file} has the column ${prop}, which no answer holds`);
			}
		}
	}
	if (apiIncludes.includes('parent_account')) {
		throw new Error('generated/api-includes.ts carries the YAML spelling parent_account (#742)');
	}
	assertContains(
		apiIncludes,
		/as const satisfies Readonly<Record<string, RouteIncludes<'accounts'>>>;/,
		'generated/api-includes.ts re-checks every fragment against the manifest',
	);
	// `list` declares max_depth 1 and only `contacts`, so `opportunities` must NOT
	// leak into it from find_by_id's declaration.
	{
		const listBlock = apiIncludes.slice(apiIncludes.indexOf('\tlist: {'));
		if (listBlock.includes('opportunities')) {
			throw new Error('generated/api-includes.ts leaked a find_by_id path into the list route');
		}
	}

	// ── the emitted controller enforces the allowlist ───────────────────────
	const accountController = reads('modules/accounts/account.controller.ts');
	assertContains(
		accountController,
		/this\.resolveInclude\(include, ACCOUNTS_API_INCLUDES\.find_by_id\)/,
		'account.controller.ts resolves ?include= against the find_by_id allowlist',
	);
	assertContains(
		accountController,
		/throw new BadRequestException\(\{ statusCode: 400, error: 'Bad Request', code: err\.code, path: err\.path, message: err\.message \}\)/,
		'account.controller.ts turns a disallowed include into a 400',
	);
	assertContains(
		accountController,
		/written as relation keys \(camelCase\)/,
		'account.controller.ts tells clients include paths are relation keys (#742)',
	);
	// A route with NO allowlist still validates — closed by default (charter I6).
	const contactController = reads('modules/contacts/contact.controller.ts');
	assertContains(
		contactController,
		/this\.resolveInclude\(include, undefined\)/,
		'contact.controller.ts rejects any ?include= (no api.includes block)',
	);

	// ── the repository carries the typed include (REL-2 §2.3) ──────────────
	const accountRepository = reads('modules/accounts/account.repository.ts');
	assertContains(
		accountRepository,
		/extends IntegratedEntityRepository<\n\s*Account,\n\s*typeof accounts,\n\s*Relations,/,
		'account.repository.ts binds Relations as the third type parameter',
	);
	assertContains(
		accountRepository,
		/export type AccountInclude = IncludeOf<'accounts'>;/,
		'account.repository.ts exports its include surface',
	);
	assertContains(
		accountRepository,
		/override async findById<W extends AccountInclude = AccountNoInclude, C extends AccountColumns \| undefined = undefined>/,
		'account.repository.ts findById takes a typed column mask and include (READ-1)',
	);
	// The `(t)` is the whole assertion: RQBv2 ALIASES the root, so a predicate built
	// from the repository's own handle names a table that is not in scope and the
	// statement cannot run. Matched as the THREADED form, and the un-threaded one is
	// asserted absent — a regression here is invisible to `tsc` (REL-2 §10 Found #9).
	assertContains(
		accountRepository,
		/where: \{ RAW: this\.rootFilter\(\(t\) => eq\(t\.id, id\)\) \}/,
		'account.repository.ts scopes the RQBv2 root through rootFilter, on the alias (READ-1)',
	);
	assertNotContains(
		accountRepository,
		/RAW: \(\s*\) =>/,
		'account.repository.ts must not build a RAW predicate from a table it was not handed',
	);
	// R2: explicit from/to on every relation is why no alias is ever emitted.
	assertNotContains(
		manifest,
		/alias:/,
		'generated/relations.ts must not emit an alias (REL-1 R2)',
	);

	// ── shared/database/database.module.ts — the DRZ-2 seam, now filled ─────
	const databaseModule = reads('shared/database/database.module.ts');
	assertContains(
		databaseModule,
		/import \{ relations, SCOPES \} from '\.\.\/\.\.\/generated\/relations';/,
		'database.module.ts imports the generated manifest and its scopes',
	);
	assertContains(
		databaseModule,
		/return scopedClient\(drizzle\(\{ client: pool, relations \}\), SCOPES\);/,
		'database.module.ts scopes the client it builds over the relations (SCOPE-1)',
	);
	assertContains(
		databaseModule,
		/export type DrizzleDB = NodePgDatabase<typeof relations>;/,
		'database.module.ts parameterises DrizzleDB with the manifest type',
	);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
	const tmpBase = os.tmpdir();
	const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'codegen-smoke-'));
	log(`tmp dir: ${tmpDir}`);

	let exitCode = 0;

	try {
		// 1. bun init -y — creates package.json + tsconfig.json
		run('bun init -y', tmpDir);

		// 2. Install runtime deps (pinned).
		run(`bun add ${RUNTIME_DEPS.join(' ')}`, tmpDir);
		run(`bun add -D ${DEV_DEPS.join(' ')}`, tmpDir);

		// 2.5. Tarball mode (#190): install the packed @pattern-stack/codegen —
		// every subsequent CLI call runs from node_modules, exercising the
		// published files manifest instead of the checkout.
		if (TARBALL) installTarballs(tmpDir, run);

		// 3. Run `codegen project init --yes --with-tsconfig`
		//    tsconfig.json already exists (bun init), so init will merge aliases.
		//    `--runtime vendored` (ADR-037): this smoke is the VENDORED consumer
		//    flow — it vendors the runtime into `src/shared/**`, installs auth /
		//    connections (which vendor more), and compiles against `@shared/*`. The
		//    new `package` default would skip vendoring and break the base-class
		//    imports, so the mode is pinned to match what this flow exercises.
		run(`${cli(tmpDir)} project init --yes --with-tsconfig --runtime vendored`, tmpDir);

		// 4. Copy smoke fixtures into entities/.
		const fixtureFiles = [
			...fs.readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.yaml')).map((f) => path.join(FIXTURES_DIR, f)),
			...SYNCED_FAMILY,
		];
		if (fixtureFiles.length < 2) {
			throw new Error(
				`Expected at least 2 smoke fixtures in ${FIXTURES_DIR}, found ${fixtureFiles.length}`
			);
		}
		const entitiesDir = path.join(tmpDir, 'entities');
		fs.mkdirSync(entitiesDir, { recursive: true });
		for (const f of fixtureFiles) {
			fs.copyFileSync(f, path.join(entitiesDir, path.basename(f)));
			log(`copied fixture: ${path.basename(f)}`);
		}
		// The one live feed. It is kept apart from the others because every smoke that reads their folder would serve feeds.
		if (SCENARIO === 'default') {
			fs.copyFileSync(path.join(FIXTURES_DIR, 'auth-probe', 'notice.yaml'), path.join(entitiesDir, 'notice.yaml'));
			log('copied fixture: notice.yaml (a live feed)');
		}

		// 4.5. SEM-2: switch the semantic emitter on for the relationship
		// scenario. The CRM fixtures carry analytics tags, so `entity new` emits
		// `src/generated/semantic/{model,index}.ts` — and the `tsc` pass
		// below then type-checks the emitted model under the CONSUMER tsconfig,
		// against the real schema barrel. That compile is the actual gate for
		// this emitter; the golden snapshot only pins its text.
		if (SCENARIO === 'relationship') {
			const configPath = path.join(tmpDir, 'codegen.config.yaml');
			const config = fs.readFileSync(configPath, 'utf8');
			if (!/^generate:/m.test(config)) {
				throw new Error('codegen.config.yaml has no generate: block to extend');
			}
			fs.writeFileSync(
				configPath,
				config.replace(/^generate:\n/m, 'generate:\n  semantic: true\n'),
			);
			log('enabled generate.semantic for the relationship scenario');
		}

		// 4.6. #791 — the project's default tenancy column. org_task.yaml adopts
		// its declared `organization_id` through it; tenant_note.yaml overrides it
		// back to `tenant_id`. Asserted in `assertTenancyColumnEmission`.
		if (SCENARIO === 'default') {
			const configPath = path.join(tmpDir, 'codegen.config.yaml');
			const config = fs.readFileSync(configPath, 'utf8');
			if (/^tenancy:/m.test(config)) {
				throw new Error('codegen.config.yaml already has a tenancy: block');
			}
			fs.writeFileSync(configPath, `${config.trimEnd()}\n\ntenancy:\n  column: organization_id\n`);
			log('set tenancy.column: organization_id for the default scenario');
		}

		// 4.9. Install the events subsystem BEFORE generating: the default fixture set's `crate` (a child, RFC-0006 §5)
		// declares `emits: [crate_deleted]`, so its delete use case imports `@shared/subsystems/events` and the typed
		// bus. That is what makes this smoke's `tsc` compile a child's flat event payload and `findWithBase` pre-read.
		// (Only the default scenario carries that fixture; the relationship one has no child.)
		if (SCENARIO === 'default') {
			run(`${cli(tmpDir)} subsystem install events`, tmpDir);
			// `subsystem install` does not wire AppModule (the CLI leaves it manual), so without this the boot check
			// (openapi-verify) cannot resolve `TYPED_EVENT_BUS` for `DeleteCrateUseCase`.
			composeSubsystemModules(tmpDir);
		}

		// Who may do what: no role has the fixtures' permissions until this says so (ACCESS-2c-1).
		grantEverything(tmpDir, cli(tmpDir));

		// 5. Run `codegen entity new --all`.
		//
		// ONE run is the whole subject (#815): every `has_many` onto an entity in
		// the run is wired on a clean tree, whatever the sort order. The
		// relationship scenario then proves it literally in step 5.3 — a second
		// run changes no file.
		run(`${cli(tmpDir)} entity new --all --force`, tmpDir);

		// 5.00. #796 — every emitted time column is timestamptz, except the YAML-declared opt-outs.
		{
			const scan = assertTimestampColumns(
				path.join(tmpDir, 'src/modules'),
				collectTimezoneOptOuts(
					fixtureFiles,
					'', // the smoke config sets no tables.prefix
					projectBehaviorsTimezone(tmpDir),
				),
			);
			log(`timestamptz scan OK (${scan.calls} calls in ${scan.files} entity files)`);
		}

		// 5.0. #511 — field `unique: true` emission (default scenario fixtures).
		if (SCENARIO === 'default') {
			log('asserting field unique emission');
			assertFieldUniqueEmission(tmpDir);
			log('field unique emission OK');
			assertUniqueIndexShapes(tmpDir);
			log('unique_indexes shapes OK');
			assertTenancyColumnEmission(tmpDir);
			log('tenancy column emission OK (#791)');
			assertFamilyWithoutNaturalKey(tmpDir);
			log('family without natural key OK');
		}

		// 5.1. CGP-62 — under the `relationship` scenario, assert the
		// backend relationship emission shape on the CRM fixtures:
		// FK columns + service composition present, v1 relations() const
		// absent (DRZ-1). Runs before subsystem installs so a failure
		// shortcuts the slower steps; the install steps don't rewrite
		// entity files.
		if (SCENARIO === 'relationship') {
			log('asserting backend relationship emission for CRM fixtures');
			assertRelationshipEmission(tmpDir);
			log('relationship emission OK');
		}

		// 5.2. SEM-2 — the emitted semantic model. `tsc` proves it COMPILES;
		// these assertions prove it says the right thing, so a silently-empty
		// or mis-keyed model cannot pass by compiling.
		if (SCENARIO === 'relationship') {
			log('asserting semantic model emission for CRM fixtures');
			assertSemanticEmission(tmpDir);
			log('semantic emission OK');
		}

		// 5.3. #815 — a second `entity new --all --force` leaves `src/` byte-identical.
		if (SCENARIO === 'relationship') {
			log('asserting a second entity new --all changes no file (#815)');
			const before = snapshotTree(path.join(tmpDir, 'src'));
			run(`${cli(tmpDir)} entity new --all --force`, tmpDir);
			const diff = diffSnapshots(before, snapshotTree(path.join(tmpDir, 'src')));
			if (diff.length > 0) {
				throw new Error(
					`a second 'entity new --all' changed ${diff.length} file(s) — one run is not enough (#815):\n  ${diff.join('\n  ')}`,
				);
			}
			log('second run changed nothing OK');
		}

		// 5.5. Install the observability subsystem (combiner — ADR-025).
		// No backend flag, no schema; copies runtime/subsystems/observability via
		// copyRuntime and injects `observability:` into codegen.config.yaml. It
		// leaves app.module.ts alone: the generated SUBSYSTEM_MODULES composes
		// ObservabilityModule.forRoot() (CLI-1, #668).
		//
		// No siblings installed in this smoke — observability must typecheck
		// standalone because its @Optional() sibling injections degrade to
		// empty results when ports are absent (per OBS-5 contract).
		const appModulePath = path.join(tmpDir, 'src/app.module.ts');
		const appModuleBeforeObservability = fs.readFileSync(appModulePath, 'utf8');
		run(`${cli(tmpDir)} subsystem install observability`, tmpDir);

		// Verify install artifacts appeared.
		const configYamlPath = path.join(tmpDir, 'codegen.config.yaml');
		const configYaml = fs.readFileSync(configYamlPath, 'utf8');
		if (!configYaml.includes('observability:')) {
			throw new Error(
				'observability: block missing from codegen.config.yaml after install',
			);
		}

		let appModule = fs.readFileSync(appModulePath, 'utf8');
		if (appModule !== appModuleBeforeObservability) {
			throw new Error(
				'subsystem install observability edited app.module.ts — SUBSYSTEM_MODULES composes it (#668)',
			);
		}

		// 5.6. #287 — install the auth subsystem. Drops:
		//   - runtime/subsystems/auth/ via copyRuntime (protocols, ports,
		//     backends except schema, controller, runtime helpers, module);
		//   - auth-oauth-state.schema.ts via Hygen (sole emitter);
		//   - `auth:` block into codegen.config.yaml;
		//   - AuthModule.forRoot TODO into app.module.ts;
		//   - INTEGRATION_TOKEN_ENCRYPTION_KEY + AUTH_REDIRECT_URI_BASE into .env.config.
		run(`${cli(tmpDir)} subsystem install auth`, tmpDir);

		const configYamlAfterAuth = fs.readFileSync(configYamlPath, 'utf8');
		if (!configYamlAfterAuth.includes('auth:')) {
			throw new Error('auth: block missing from codegen.config.yaml after install');
		}
		appModule = fs.readFileSync(appModulePath, 'utf8');
		if (!appModule.includes('AuthModule')) {
			throw new Error('AuthModule TODO hint missing from app.module.ts after auth install');
		}

		// 5.6a. ADR-043 — wire the auth subsystem via the AST codemod, then
		// assert it landed: AuthModule.forRoot in app.module.ts imports. Idempotent (run twice).
		run(`${cli(tmpDir)} project upgrade-auth`, tmpDir);
		run(`${cli(tmpDir)} project upgrade-auth`, tmpDir); // idempotency
		const appModuleAfterUpgrade = fs.readFileSync(appModulePath, 'utf8');
		if (!/imports:\s*\[[^\]]*AuthModule\.forRoot/.test(appModuleAfterUpgrade)) {
			throw new Error('project upgrade-auth did not add AuthModule.forRoot to AppModule.imports');
		}

		// 5.6a. READ-1 (§8.1) — the read surface's TYPES under the consumer posture:
		// exact result types for masks / includes / finders and `@ts-expect-error`
		// negatives (TS2578 keeps them honest). Compiled by step 6's `tsc`.
		if (SCENARIO === 'relationship') {
			// `links.type-test.ts` (PART-3): the same for the three link forms.
			for (const f of ['read-api.type-test.ts', 'links.type-test.ts']) {
				fs.copyFileSync(path.join(REPO_ROOT, 'test', 'smoke', 'fixtures', 'crm-usage', f), path.join(tmpDir, 'src', f));
			}
		}

		// 5.6a'. LAYER-3b: a service with its writes off has none of them, as `tsc` (step 6) sees it.
		if (SCENARIO === 'default') {
			fs.copyFileSync(
				path.join(REPO_ROOT, 'test', 'smoke', 'fixtures', 'writes-usage', 'writes-off.type-test.ts'),
				path.join(tmpDir, 'src', 'writes-off.type-test.ts'),
			);
		}

		// KEY-1: tables whose composite keys form a cycle keep their row types (tsc, step 6).
		if (SCENARIO === 'default') {
			fs.copyFileSync(
				path.join(FIXTURES_DIR, 'key-usage', 'key-cycles.type-test.ts'),
				path.join(tmpDir, 'src', 'key-cycles.type-test.ts'),
			);
		}

		// 5.6b. Copy the auth-probe module into src/ so step 7.5 can boot it
		// over HTTP against the vendored auth runtime (ADR-043 both-direction
		// assertion). Lives in src/ so tsc (step 6) validates it too.
		fs.copyFileSync(
			path.join(REPO_ROOT, 'test', 'smoke', 'fixtures', 'auth-probe', 'auth-probe.module.ts'),
			path.join(tmpDir, 'src', 'auth-probe.module.ts'),
		);
		if (SCENARIO === 'default') {
			fs.copyFileSync(
				path.join(REPO_ROOT, 'test', 'smoke', 'fixtures', 'auth-probe', 'feed-probe.module.ts'),
				path.join(tmpDir, 'src', 'feed-probe.module.ts'),
			);
		}

		const envConfigPath = path.join(tmpDir, '.env.config');
		if (!fs.existsSync(envConfigPath)) {
			throw new Error('.env.config not created by auth install');
		}
		const envConfig = fs.readFileSync(envConfigPath, 'utf8');
		if (!envConfig.includes('INTEGRATION_TOKEN_ENCRYPTION_KEY=')) {
			throw new Error('INTEGRATION_TOKEN_ENCRYPTION_KEY missing from .env.config after auth install');
		}

		// 5.7. #287 / #303 fix #5 — install the auth-integrations starter. Vendors:
		//   - examples/auth-integrations/runtime/connections/** →
		//       <vendorRoot>/connections/** (full-file copies, not via Hygen).
		//       `vendorRoot` defaults to `<paths.backend_src>/modules` per fix #5;
		//       starter sits next to the codegen-emitted integration entity module.
		//   - examples/auth-integrations/definitions/entities/connection.yaml →
		//       <paths.entities>/connection.yaml (the CLI's entities directory);
		//   - ConnectionsAuthModule TODO into app.module.ts.
		run(`${cli(tmpDir)} subsystem install auth-integrations`, tmpDir);

		// #303 fix #5: vendor target is `<modules>/connections/` with
		// subfolders (`adapters/`, `facade/`, `oauth/use-cases/`). Assert
		// one file from every layer plus the root module so the smoke
		// catches any future regression in the install template's layout.
		const connectionsRoot = path.join(tmpDir, 'src/modules/connections');
		const expectedVendoredFiles = [
			'connections-auth.module.ts',
			'adapters/connection-reader.adapter.ts',
			'adapters/connection-token-writer.adapter.ts',
			'adapters/connection-grant-sink.adapter.ts',
			'facade/connections.service.ts',
			'oauth/use-cases/create-or-update-from-oauth-grant.use-case.ts',
			'oauth/use-cases/disconnect-connection.use-case.ts',
			'oauth/use-cases/list-user-connections.use-case.ts',
			'oauth/use-cases/mark-connection-requires-reauth.use-case.ts',
		];
		for (const rel of expectedVendoredFiles) {
			const abs = path.join(connectionsRoot, rel);
			if (!fs.existsSync(abs)) {
				throw new Error(
					`expected vendored file missing after auth-integrations install: ${rel}`,
				);
			}
		}

		// #303 fix #3: vendored adapters must NOT carry the bare-package
		// `@pattern-stack/codegen/runtime/subsystems/auth` import — the
		// package's `exports` map refuses it. The install points them at the
		// project's auth subsystem at copy time: here the vendored copy. The
		// package mode is `run-smoke-subsystems.ts`' package leg.
		for (const rel of expectedVendoredFiles) {
			const abs = path.join(connectionsRoot, rel);
			const src = fs.readFileSync(abs, 'utf-8');
			if (src.includes('@pattern-stack/codegen/runtime/subsystems/auth')) {
				throw new Error(
					`vendored ${rel} still imports from '@pattern-stack/codegen/runtime/subsystems/auth' — install-time rewriter regression (#303 fix #3)`,
				);
			}
		}

		// #303 fix #5: the legacy `<shared>/integrations/` vendor target
		// must be empty — the new layout fully replaces it.
		const legacySharedIntegrations = path.join(
			tmpDir,
			'src/shared/integrations',
		);
		if (fs.existsSync(legacySharedIntegrations)) {
			throw new Error(
				`legacy vendor target ${legacySharedIntegrations} should not exist after auth-integrations install (#303 fix #5)`,
			);
		}
		// `project init` sets `paths.entities: entities`; the install vendors
		// into the CLI's entities directory (#634).
		const connectionYamlPath = path.join(
			tmpDir,
			'entities/connection.yaml',
		);
		if (!fs.existsSync(connectionYamlPath)) {
			throw new Error(
				'connection.yaml not vendored by auth-integrations install',
			);
		}
		appModule = fs.readFileSync(appModulePath, 'utf8');
		if (!appModule.includes('ConnectionsAuthModule')) {
			throw new Error(
				'ConnectionsAuthModule TODO hint missing from app.module.ts after auth-integrations install',
			);
		}

		// 5.8. Generate the codegen layer the vendored starter imports.
		//
		// `subsystem install auth-integrations` vendors `connection.yaml` into
		// entities/ AFTER step 5's `entity new --all` ran, and its own next-step
		// output tells the operator to run `entity new connection`. Until this
		// step existed the smoke stopped one command short of the documented
		// consumer flow, so the starter's imports of
		// `<modules>/connections/connection.{entity,service}` and
		// `<modules>/connections/connections.module` could not resolve — 13
		// TS2307s that the old message-matching tsc filter hid by excluding the
		// vendored subfolders wholesale (#576). Completing the flow is the fix;
		// the exclusion is gone.
		run(`${cli(tmpDir)} entity new ${path.join('entities', 'connection.yaml')} --force`, tmpDir);
		const connectionService = path.join(connectionsRoot, 'connection.service.ts');
		if (!fs.existsSync(connectionService)) {
			throw new Error(
				`entity new connection did not emit ${connectionService} — the vendored starter imports it`,
			);
		}

		// 6. Typecheck the scaffolded project.
		//
		// `tsc --noEmit --skipLibCheck` catches parse errors, broken imports
		// and real type errors in the generated code (the dogfood bug class
		// this harness targets: HTML-escaped enum unions, missing query
		// methods, wrong use-case names, unresolvable relative imports).
		//
		// Diagnostics are scoped to files inside the generated project — by
		// LOCATION, never by message. See test/smoke/_consumer-errors.ts:
		// there are no error-class exclusions, and none may be added (I9).
		log('running bunx tsc --noEmit --skipLibCheck');
		const tsc = runSilent('bunx tsc --noEmit --skipLibCheck', tmpDir);
		const consumerErrors = tscGateErrors({ code: tsc.code, output: tsc.out + tsc.err }, tmpDir);
		if (consumerErrors.length > 0) {
			for (const line of consumerErrors) console.error(line);
			logError(
				`${consumerErrors.length} typecheck errors in consumer-emitted code`
			);
			exitCode = 1;
		} else {
			log('tsc OK (consumer-emitted code is syntax-clean)');
		}

		// 6.0. What a server gets with a live feed, compiled as a server that names no browser: Node's types and no `DOM`
		// library. The compile above can't see a browser's name (`BodyInit`), because Bun's types declare them.
		if (SCENARIO === 'default') {
			log('typechecking the vendored runtime and the generated files with lib ES2024 and the types of node only');
			fs.writeFileSync(
				path.join(tmpDir, 'tsconfig.server.json'),
				JSON.stringify({ extends: './tsconfig.json', compilerOptions: { lib: ['ES2024'], types: ['node'] }, include: ['src/shared', 'src/generated'] }),
			);
			if (!fs.existsSync(path.join(tmpDir, 'src/shared/sync/nest.ts'))) throw new Error('the feeds\' runtime is not vendored: the server typecheck would not see it');
			const server = runSilent('bunx tsc --noEmit --skipLibCheck -p tsconfig.server.json', tmpDir);
			const serverErrors = tscGateErrors({ code: server.code, output: server.out + server.err }, tmpDir);
			if (serverErrors.length > 0) {
				for (const line of serverErrors) console.error(line);
				logError(`${serverErrors.length} typecheck errors in a server project without the browser's types`);
				exitCode = 1;
			} else {
				log("server tsc OK (no browser's name in what a server gets)");
			}
		}

		// 6.1. #811 — api:false entities: content assertion beside the tsc gate.
		if (SCENARIO === 'default') {
			try {
				assertApiFalseEmission(tmpDir);
				log('api:false emission OK');
			} catch (e) {
				logError(`api:false emission: ${(e as Error).message}`);
				exitCode = 1;
			}
		}

		// 7. OPENAPI-4: verify /docs-json is populated by importing the
		//    generated AppModule programmatically and calling
		//    registry.build(). Skipping HTTP boot — faster + deterministic.
		//
		//    The generated AppModule in src/ wires the OPENAPI_REGISTRY
		//    provider (OPENAPI-4's `init-scaffold` change); every entity
		//    module registers its DTO schemas at onModuleInit (OPENAPI-2).
		//    Here we spin up a standalone application context (no HTTP
		//    listener), fetch the registry, build the document, and assert
		//    the shape the spec requires.
		if (exitCode === 0) {
			log('verifying /docs-json via programmatic AppModule import');
			const verifyResult = runSilent(
				// The default scenario's fixtures carry the joined-table family; the relationship scenario's do not.
				`bun ${path.join(REPO_ROOT, 'test', 'smoke', 'verify-openapi.ts')} ${tmpDir}${SCENARIO === 'default' ? ' family' : ''}`,
				tmpDir,
			);
			if (verifyResult.code !== 0) {
				console.error(verifyResult.out);
				console.error(verifyResult.err);
				logError('openapi verification failed');
				exitCode = 1;
			} else {
				log('openapi OK (/docs-json shape verified)');
				// Surface the verify script's own log lines for visibility.
				if (verifyResult.out.trim()) {
					for (const line of verifyResult.out.split('\n')) {
						if (line.trim()) log(`  ${line}`);
					}
				}
			}
		}

		// 7.5. ADR-043: boot the auth-probe module over HTTP against the vendored
		// auth runtime and assert the closed-by-default data plane both ways —
		// unauth → 401, authed → 200 + ALS-scoped principal, @Public → 200.
		if (exitCode === 0) {
			log('verifying closed-by-default auth boot (probe module over HTTP)');
			const authVerify = runSilent(
				`bun ${path.join(REPO_ROOT, 'test', 'smoke', 'verify-auth-boot.ts')} ${tmpDir}${SCENARIO === 'default' ? ' feeds' : ''}`,
				tmpDir,
			);
			if (authVerify.code !== 0) {
				console.error(authVerify.out);
				console.error(authVerify.err);
				logError('auth boot verification failed');
				exitCode = 1;
			} else {
				log('auth OK (closed-by-default data plane verified)');
				if (authVerify.out.trim()) {
					for (const line of authVerify.out.split('\n')) {
						if (line.trim()) log(`  ${line}`);
					}
				}
			}
		}

		// 8. TODO: bunx nest build — requires nest-cli + tsc-watch shimmery that
		//    we'd rather not tangle with yet. The tsc --noEmit check above covers
		//    the same compilation graph for the smoke purpose.
	} catch (err: unknown) {
		logError(err instanceof Error ? err.message : String(err));
		exitCode = 1;
	} finally {
		cleanup(tmpDir);
	}

	if (exitCode === 0) {
		log('smoke PASS');
	} else {
		log('smoke FAIL');
	}
	return exitCode;
}

main().then((code) => process.exit(code));
