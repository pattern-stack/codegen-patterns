/**
 * Relations emitter — golden manifest snapshot (ADR-044, REL-1).
 *
 * Exercises the REAL post-step path — `loadRelationsEmitContext` →
 * `emitRelationsManifest`, exactly what `entity new` calls — into a tmp dir, and
 * compares the written file byte-for-byte against the checked-in
 * `test/relations-golden/snapshot/relations.ts`.
 *
 * The fixture set (`test/relations-golden/`) covers every emission rule in one
 * manifest: self-referential belongs_to, NOT NULL vs nullable belongs_to, an
 * explicit relationship `nullable:` overriding its field, has_many, has_one, an
 * irregular explicit plural (`persons`, which `pluralize` would render
 * "people"), and a junction's four derived edges.
 *
 * Regenerate after intentional emitter changes:
 *   UPDATE_RELATIONS_GOLDEN=1 bun test src/__tests__/emitters/relations/golden-manifest.test.ts
 */

import { afterAll, describe, expect, it } from 'bun:test';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
	emitRelationsManifest,
	loadRelationsEmitContext,
} from '../../../emitters/relations/index';

const GOLDEN_ROOT = resolve(import.meta.dir, '../../../../test/relations-golden');
const ENTITIES_DIR = join(GOLDEN_ROOT, 'entities');
const JUNCTIONS_DIR = join(GOLDEN_ROOT, 'junctions');
const SNAPSHOT_FILE = join(GOLDEN_ROOT, 'snapshot', 'relations.ts');
const UPDATE = process.env.UPDATE_RELATIONS_GOLDEN === '1';

const tmpRoot = mkdtempSync(join(tmpdir(), 'rel-golden-'));
const outDir = join(tmpRoot, 'generated');

const { ctx } = loadRelationsEmitContext(
	GOLDEN_ROOT,
	{},
	{ entitiesDir: ENTITIES_DIR, junctionsDir: JUNCTIONS_DIR },
);
const result = emitRelationsManifest(ctx, outDir);

afterAll(() => {
	rmSync(tmpRoot, { recursive: true, force: true });
});

describe('relations golden manifest', () => {
	if (UPDATE) {
		it('regenerates the checked-in snapshot', () => {
			mkdirSync(join(GOLDEN_ROOT, 'snapshot'), { recursive: true });
			cpSync(result.file, SNAPSHOT_FILE);
			expect(existsSync(SNAPSHOT_FILE)).toBe(true);
		});
		return;
	}

	const emitted = readFileSync(result.file, 'utf-8');

	it('loads every fixture (guards against a silently empty sweep)', () => {
		expect(ctx.entities.map((e) => e.name)).toEqual([
			'account',
			'contact',
			'note',
			'opportunity',
			'person',
			'saved_view',
		]);
		expect(ctx.junctions).toHaveLength(1);
		expect(result.warnings).toEqual([]);
	});

	it('is byte-identical to the snapshot', () => {
		expect(emitted).toBe(readFileSync(SNAPSHOT_FILE, 'utf-8'));
	});

	it('is idempotent — a second emit produces the same bytes', () => {
		const second = emitRelationsManifest(ctx, join(tmpRoot, 'again'));
		expect(second.content).toBe(emitted);
	});

	it('resolves the target table from the registry, not by re-pluralizing', () => {
		// contact.people → person, whose YAML declares `plural: persons`.
		// `pluralize('person')` is "people"; emitting that would not compile.
		expect(emitted).toContain('people: r.many.persons(');
		expect(emitted).not.toContain('r.many.people(');
	});

	it('emits no `alias` — every relation carries explicit from/to (R2)', () => {
		expect(emitted).not.toContain('alias:');
		const relationLines = emitted
			.split('\n')
			.filter((l) => /^\t\t\w+: r\.(one|many)\./.test(l));
		expect(relationLines.length).toBeGreaterThan(0);
		for (const line of relationLines) {
			expect(line, `missing from/to: ${line}`).toContain('from: r.');
			expect(line, `missing from/to: ${line}`).toContain('to: r.');
		}
	});

	it('emits the junction many-to-many as a .through() hop on both parents', () => {
		// `contact` declares soft_delete, so the hop INTO contacts carries the REL-2
		// per-hop predicate; `opportunity` declares no scope, so the reverse hop does
		// not. Both are `.through()` the junction either way.
		expect(emitted).toContain(
			"contacts: r.many.contacts({ from: r.opportunities.id.through(r.opportunityContacts.opportunityId), to: r.contacts.id.through(r.opportunityContacts.contactId), where: { RAW: (t) => hopScope(t, CONTACTS_SCOPE, 'opportunities.contacts') } }),",
		);
		expect(emitted).toContain(
			'opportunities: r.many.opportunities({ from: r.contacts.id.through(r.opportunityContacts.contactId), to: r.opportunities.id.through(r.opportunityContacts.opportunityId) }),',
		);
	});

	// ── REL-2 (#587): the per-hop scope predicate ───────────────────────────
	it('imports hopScope and emits one EXPORTED scope constant per SCOPED table', () => {
		// UNSCOPED too: `SCOPES` names every unscoped entity table explicitly (READ-1 §5.1).
		expect(emitted).toContain(
			"import { hopScope, scopeSql, tableScope, UNSCOPED, type ScopeConfig, type LinkEnd } from '@pattern-stack/codegen/runtime/base-classes/scope-filters';",
		);
		// saved_view: tenant_scoped + soft_delete + user_tracking every axis on.
		expect(emitted).toContain(
			"export const SAVED_VIEWS_SCOPE = tableScope(schema.saved_views, { tenantScoped: true, tenantColumn: 'tenantId', softDelete: true, userTracking: true });",
		);
		// account: tenant_scoped + soft_delete.
		expect(emitted).toContain(
			"export const ACCOUNTS_SCOPE = tableScope(schema.accounts, { tenantScoped: true, tenantColumn: 'tenantId', softDelete: true, userTracking: false });",
		);
		// contact: soft_delete only, one conjunct.
		expect(emitted).toContain(
			"export const CONTACTS_SCOPE = tableScope(schema.contacts, { tenantScoped: false, softDelete: true, userTracking: false });",
		);
		// note / opportunity / person declare nothing, so no constant.
		expect(emitted).not.toContain('NOTES_SCOPE');
		expect(emitted).not.toContain('OPPORTUNITIES_SCOPE');
		expect(emitted).not.toContain('PERSONS_SCOPE');
	});

	it("a link's constant names its scoped end's own (LINK-1)", () => {
		// Only `contact` can drop a row, so it is the only end. `scope:` is a reference: one printed copy per scope.
		expect(emitted).toContain(
			"export const OPPORTUNITY_CONTACTS_SCOPE = tableScope(schema.opportunityContacts, { tenantScoped: false, softDelete: false, userTracking: false, ends: [{ table: schema.contacts, key: 'contactId', scope: CONTACTS_SCOPE }] });",
		);
		const constants = [...emitted.matchAll(/^export const (\w+_SCOPE) =/gm)].map((m) => m[1]);
		expect(constants).toEqual(['ACCOUNTS_SCOPE', 'CONTACTS_SCOPE', 'SAVED_VIEWS_SCOPE', 'OPPORTUNITY_CONTACTS_SCOPE']);
	});

	// ── READ-1 (#843), LINK-1: the exported root scope of every table ─────────
	it('exports SCOPES — every entity and junction table, unscoped ones as UNSCOPED', () => {
		const block = emitted.slice(emitted.indexOf('export const SCOPES = {'));
		const body = block.slice(0, block.indexOf('} as const satisfies'));
		expect(body).toContain('\taccounts: ACCOUNTS_SCOPE,');
		expect(body).toContain('\tcontacts: CONTACTS_SCOPE,');
		expect(body).toContain('\tnotes: tableScope(schema.notes, UNSCOPED),');
		expect(body).toContain('\topportunities: tableScope(schema.opportunities, UNSCOPED),');
		expect(body).toContain('\tpersons: tableScope(schema.persons, UNSCOPED),');
		expect(body).toContain('\tsaved_views: SAVED_VIEWS_SCOPE,');
		expect(body).toContain('\topportunityContacts: OPPORTUNITY_CONTACTS_SCOPE,');
		expect(emitted).toContain('} as const satisfies Partial<Record<keyof typeof schema, ScopeConfig>>;');
	});

	it('exports inScope — the scope of each table as SQL, links too, from its SCOPES entry (SCOPE-1)', () => {
		const block = emitted.slice(emitted.indexOf('export const inScope = {'));
		const body = block.slice(0, block.indexOf('};'));
		expect(body).toContain('\taccounts: scopeSql(SCOPES.accounts),');
		expect(body).toContain('\tnotes: scopeSql(SCOPES.notes),');
		expect(body).toContain('\topportunityContacts: scopeSql(SCOPES.opportunityContacts),');
		// The scoped client does what the old root helper did.
		expect(emitted).not.toContain('rootScope');
	});

	it('every relation whose target is scoped carries a where — and no other does', () => {
		const relationLines = emitted
			.split('\n')
			.filter((l) => /^\t\t\w+: r\.(one|many)\./.test(l));
		expect(relationLines.length).toBeGreaterThan(0);
		for (const line of relationLines) {
			// The target table is the one named right after `r.one.` / `r.many.`.
			const target = /r\.(?:one|many)\.(\w+)\(/.exec(line)?.[1];
			const scoped =
				target === 'accounts' || target === 'contacts' || target === 'saved_views' || target === 'opportunityContacts';
			if (scoped) {
				expect(line, `scoped hop without a predicate: ${line.trim()}`).toContain(
					'where: { RAW: (t) => hopScope(t,',
				);
			} else {
				expect(line, `unscoped hop with a predicate: ${line.trim()}`).not.toContain(
					'hopScope(',
				);
			}
		}
	});

	it('names the relation in the hop predicate so a throw points at the declaration', () => {
		expect(emitted).toContain("hopScope(t, ACCOUNTS_SCOPE, 'contacts.account')");
		expect(emitted).toContain("hopScope(t, CONTACTS_SCOPE, 'persons.contact')");
		expect(emitted).toContain("hopScope(t, SAVED_VIEWS_SCOPE, 'saved_views.parentView')");
	});

	it('exports the typed-include helpers the generated repositories hang on', () => {
		expect(emitted).toContain('export type Relations = typeof relations;');
		expect(emitted).toContain('export type IncludeOf<TTable extends keyof Relations>');
		expect(emitted).toContain('export type ResultOf<');
		// `IncludeOf` reaches `with` through a CONDITIONAL indexed access, so a
		// relation-less table's repository still compiles (REL-2 §2.5).
		expect(emitted).toContain(
			"'with' extends keyof DBQueryConfig<'one', Relations, Relations[TTable]>",
		);
	});
});
