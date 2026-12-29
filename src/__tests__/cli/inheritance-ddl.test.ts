/**
 * RFC-0006 / #875 slices S1–S2, end to end through the real CLI: `entity new` and
 * `entity validate` over a project holding the fixture family.
 *
 *  - the family validates clean (`entity validate`);
 *  - `entity new --all` emits the DDL: the child's shared key, both composite
 *    FKs and the kind CHECK; the base's uniques; a `match:` as one composite FK
 *    over a derived column; an enum, `choices_of:` too, as `text` held by a CHECK (ENUM-1);
 *  - rendering a child (or a `match:` referrer) alone re-renders its base (target);
 *  - a cross-entity rule violation is reported by BOTH commands, naming the
 *    entities (the analyze path and the generation pre-flight agree);
 *  - `natural_key:` alone changes no emitted byte.
 *
 * Projects live under `test/tmp/` (gitignored).
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';

// Each case spawns the real CLI over a whole family (~2.5s); the 5s default trips under a loaded machine.
setDefaultTimeout(60_000);
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { grantEverything } from '../../../test/_grant-everything';

const REPO = path.resolve(import.meta.dir, '../../..');
const CLI = path.join(REPO, 'src/cli/index.ts');
const FAMILY = path.join(REPO, 'test/fixtures/inheritance/entities');
const roots: string[] = [];
/** The fixture base's kinds, as a column's `enum:` and its check list them. */
const KINDS = "'meeting', 'email', 'message'";

function project(prefix: string, entities: Record<string, string>): string {
	fs.mkdirSync(path.join(REPO, 'test/tmp'), { recursive: true });
	const root = fs.mkdtempSync(path.join(REPO, `test/tmp/${prefix}-`));
	roots.push(root);
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), 'runtime: vendored\npaths:\n  entities: entities\n');
	for (const [name, body] of Object.entries(entities)) {
		fs.mkdirSync(path.join(root, 'entities'), { recursive: true });
		fs.writeFileSync(path.join(root, 'entities', name), body);
	}
	return root;
}

function familyProject(prefix: string, edit?: (files: Record<string, string>) => void): string {
	const files: Record<string, string> = {};
	for (const f of fs.readdirSync(FAMILY)) files[f] = fs.readFileSync(path.join(FAMILY, f), 'utf8');
	edit?.(files);
	return project(prefix, files);
}

const run = (root: string, args: string[]) => {
	grantEverything(root);
	const r = spawnSync('bun', [CLI, ...args], { cwd: root, encoding: 'utf8' });
	return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
};

afterAll(() => {
	if (!process.env.KEEP_SMOKE_DIR) for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

describe('the family validates', () => {
	it('entity validate is clean over the fixture family', () => {
		const root = familyProject('inh-validate');
		const r = run(root, ['entity', 'validate']);
		expect(r.out).toContain('All entities validated');
		expect(r.status).toBe(0);
	});

	it('entity validate reports a cross-entity violation, naming both entities', () => {
		const root = familyProject('inh-validate-bad', (f) => {
			f['meeting.yaml'] = f['meeting.yaml']!.replace('inherits: communication', 'inherits:\n  base: communication\n  as: call');
		});
		const r = run(root, ['entity', 'validate']);
		expect(r.status).toBe(1);
		expect(r.out).toContain("R2 — 'meeting' is the 'call' kind of 'communication'");
	});
});

describe('the family generates (S2: the DDL)', () => {
	const read = (root: string, rel: string) => fs.readFileSync(path.join(root, 'src/modules', rel), 'utf8');

	it('entity new --all emits every table, with the shared key, both composite FKs and the kind CHECK', () => {
		const root = familyProject('inh-all');
		const r = run(root, ['entity', 'new', '--all', '--force']);
		expect(r.status).toBe(0);

		const meeting = read(root, 'meetings/meeting.entity.ts');
		expect(meeting).toContain("id: uuid('id').primaryKey(),");
		expect(meeting).not.toContain('defaultRandom');
		expect(meeting).toContain("kind: text('kind', { enum: ['meeting'] }).notNull().default('meeting')");
		expect(meeting).toContain("tenantId: uuid('tenant_id').notNull()");
		expect(meeting).toContain("name: 'meetings_communication_kind_fk'");
		expect(meeting).toContain("name: 'meetings_communication_tenant_fk'");
		// a rename of the kind moves the child (ENUM-1); the tenant's key stays as it was
		expect(meeting).toMatch(/name: 'meetings_communication_kind_fk',[^}]*\}\)\.onDelete\('cascade'\)\.onUpdate\('cascade'\)/);
		expect(meeting).toMatch(/name: 'meetings_communication_tenant_fk',[^}]*\}\)\.onDelete\('cascade'\),/);
		expect(meeting).toContain("check('meetings_kind_check'");
		expect(meeting).toContain("import { communications } from '../communications/communication.entity';");
		// its kind is one value, which the kind CHECK holds: no list of choices to check
		expect(meeting).not.toContain("check('meetings_kind_in'");

		const base = read(root, 'communications/communication.entity.ts');
		expect(base).toContain("unique('communications_id_kind_uniq').on(tCols.id, tCols.kind)");
		// one callback parameter name for every table, camelCase so no plural can equal it (#813)
		expect(meeting).toContain('(tCols): PgTableExtraConfigValue[] => [');
		expect(base).toContain('(tCols) => [');
		expect(base).toContain("unique('communications_id_tenant_id_uniq').on(tCols.id, tCols.tenantId)");
		expect(base).toContain(`kind: text('kind', { enum: [${KINDS}] }).notNull()`);
		expect(base).toContain(`check('communications_kind_in', sql\`\${tCols.kind} IN (${KINDS})\`)`);
		expect(base).not.toContain('pgEnum');
		expect(fs.existsSync(path.join(root, 'src/modules/communications/communication.enums.ts'))).toBe(false);

		// a child has write use cases like any entity (S5): its flat DTOs extend the base's and its repository writes the pair
		expect(fs.existsSync(path.join(root, 'src/modules/meetings/use-cases/create-meeting.use-case.ts'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/modules/meetings/use-cases/find-meeting-by-id.use-case.ts'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/modules/communications/use-cases/create-communication.use-case.ts'))).toBe(true);
	});

	it('a match: is one composite FK with a derived column shared by two relationships (M3)', () => {
		const root = familyProject('inh-match');
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const participant = read(root, 'communication-participants/communication-participant.entity.ts');
		expect(participant.split(`communicationKind: text('communication_kind', { enum: [${KINDS}] }).notNull(),`)).toHaveLength(2);
		expect(participant).toContain("check('communication_participants_communication_kind_in'");
		// both keys over the matched kind follow a rename; the second copies it through the role
		expect(participant.match(/\.onUpdate\('cascade'\)/g)).toHaveLength(2);
		expect(participant).toContain("name: 'communication_participants_communication_992f24cd_fk'");
		expect(participant).toContain('columns: [tCols.communicationId, tCols.communicationKind, tCols.tenantId],');
		expect(participant).toContain('foreignColumns: [communications.id, communications.kind, communications.tenantId],');
		expect(participant).toContain("name: 'communication_participants_role_communication_kind_kind_fk'");
		expect(participant).toContain('foreignColumns: [communication_participant_roles.id, communication_participant_roles.kind],');
		expect(participant).toContain("}).onDelete('restrict')");
		// the single-column FK is gone, and so is its now-unused import
		expect(participant).not.toContain('.references((): AnyPgColumn => communications');
		expect(participant).not.toContain('.references((): AnyPgColumn => communication_participant_roles');
		expect(participant).toContain("import { communications } from '../communications/communication.entity';");
		const role = read(root, 'communication-participant-roles/communication-participant-role.entity.ts');
		expect(role).toContain("unique('communication_participant_roles_id_kind_uniq').on(tCols.id, tCols.kind)");
		expect(role).toContain(`text('kind', { enum: [${KINDS}] }).notNull()`); // choices_of: the owner's list
		expect(role).not.toContain('.enums');
	});

	it('a string literal in a raw-SQL predicate is not rewritten (the callback parameter is passed, never patched in)', () => {
		const root = familyProject('inh-literal', (f) => {
			f['communication_participant.yaml'] = f['communication_participant.yaml']!
				.replace('fields:\n', 'fields:\n  note:\n    type: string\n    nullable: true\n')
				.concat("\nunique_indexes:\n  - name: participant_note_uniq\n    fields: [party_id]\n    where: \"note <> 'https://t.co'\"\n");
		});
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const participant = read(root, 'communication-participants/communication-participant.entity.ts');
		expect(participant).toContain("'https://t.co'");
		expect(participant).not.toContain('https://tCols.co');
		expect(participant).toContain('${tCols.note}');
	});

	it('every generated entity module loads at runtime, whichever is imported first (no TDZ across a base/child cycle)', () => {
		// communication -> organizer (a participant) while a participant -> communication: a cycle between two entity
		// modules. tsc cannot see a top-level read of another module run before it finished loading; only importing can.
		const root = familyProject('inh-tdz', (f) => {
			f['communication.yaml'] = f['communication.yaml']!.concat(
				'\nrelationships:\n  organizer:\n    type: belongs_to\n    target: communication_participant\n    foreign_key: organizer_id\n    nullable: true\n',
			);
		});
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const modulesDir = path.join(root, 'src/modules');
		const files = fs
			.readdirSync(modulesDir)
			.flatMap((d) => fs.readdirSync(path.join(modulesDir, d)).filter((f) => f.endsWith('.entity.ts')).map((f) => path.join(modulesDir, d, f)));
		expect(files.length).toBe(fs.readdirSync(FAMILY).length);
		const failures: string[] = [];
		for (const file of files) {
			const r = spawnSync('bun', ['-e', `await import(${JSON.stringify(file)})`], { cwd: REPO, encoding: 'utf8' });
			if (r.status !== 0) failures.push(`${path.relative(modulesDir, file)}: ${(r.stderr || r.stdout).split('\n').find((l) => /Error/.test(l)) ?? 'failed'}`);
		}
		expect(failures).toEqual([]);
	});

	describe('a derived match: column and its nullability', () => {
		const participant = (first: string, second: string) =>
			[
				'entity:',
				'  name: communication_participant',
				'  plural: communication_participants',
				'tenant_scoped: true',
				'fields:',
				'  tenant_id: { type: uuid, required: true }',
				'relationships:',
				first,
				second,
				'',
			].join('\n');
		const communication = [
			'  communication:',
			'    type: belongs_to',
			'    target: communication',
			'    foreign_key: communication_id',
			'    match: { communication_kind: kind }',
		].join('\n');
		const role = (nullable: boolean) =>
			[
				'  role:',
				'    type: belongs_to',
				'    target: communication_participant_role',
				'    foreign_key: role_id',
				...(nullable ? ['    nullable: true'] : []),
				'    match: { communication_kind: kind }',
			].join('\n');

		it('is NOT NULL when ANY matching FK is NOT NULL, whichever is declared first', () => {
			// A nullable `role` declared before the NOT NULL `communication` used to make the shared column
			// nullable, and MATCH SIMPLE then skipped BOTH composite FKs on a NULL.
			const root = familyProject('inh-m3null', (f) => {
				f['communication_participant.yaml'] = participant(role(true), communication);
			});
			expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
			const out = read(root, 'communication-participants/communication-participant.entity.ts');
			expect(out).toContain(`communicationKind: text('communication_kind', { enum: [${KINDS}] }).notNull(),`);
			expect(out).not.toContain('_match_check');
		});

		it('when EVERY matching FK is nullable, a SET FK must have its derived column (a CHECK per FK)', () => {
			const root = familyProject('inh-nullable-match');
			expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
			const note = read(root, 'communication-notes/communication-note.entity.ts');
			expect(note).toContain(`communicationKind: text('communication_kind', { enum: [${KINDS}] }),`);
			expect(note).toContain("check('communication_notes_communication_id_needs_35fe1ace_match_check'");
			expect(note).toContain('${tCols.communicationId} IS NULL OR ${tCols.communicationKind} IS NOT NULL');
			expect(note).toContain("check('communication_notes_role_id_needs_35fe1ace_match_check'");
			expect(note).toContain('${tCols.roleId} IS NULL OR ${tCols.communicationKind} IS NOT NULL');
		});
	});

	it("a match: onto the base's tenant column shares the base's own unique(id, tenant) — one constraint, not two", () => {
		const root = familyProject('inh-match-tenant', (f) => {
			f['tenant_ref.yaml'] = [
				'entity:',
				'  name: tenant_ref',
				'  plural: tenant_refs',
				'fields:',
				'  label: { type: string, required: true }',
				'relationships:',
				'  communication:',
				'    type: belongs_to',
				'    target: communication',
				'    foreign_key: communication_id',
				'    match: { comm_tenant_id: tenant_id }',
				'    cross_tenant: true',
				'',
			].join('\n');
		});
		const r = run(root, ['entity', 'new', '--all', '--force']);
		expect(r.out).not.toContain('declare the same unique');
		expect(r.status).toBe(0);
		const base = read(root, 'communications/communication.entity.ts');
		expect(base.match(/communications_id_tenant_id_uniq/g)).toHaveLength(1);
	});

	it('rendering a child alone refuses a bad roles: on its base cleanly, writing nothing', () => {
		const root = familyProject('inh-counterpart-roles', (f) => {
			f['communication.yaml'] = f['communication.yaml']!.concat('\nroles:\n  organizer:\n    target: no_such_entity\n    cardinality: one\n');
		});
		const r = run(root, ['entity', 'new', 'entities/meeting.yaml', '--force']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain('no_such_entity');
		// nothing for the child either (the default is --continue-on-error): it is rendered from the base's YAML,
		// so it is rejected with the base, before hygen runs
		expect(r.out).toContain("'communication' failed validation");
		expect(fs.existsSync(path.join(root, 'src/modules/meetings'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'src/modules/communications'))).toBe(false);
	});

	it("a rejected counterpart rejects every dependant, not just the first hop (a chain is rejected whole)", () => {
		// communication is rejected (emits:); communication_part's match: targets it; the two part kinds inherit
		// communication_part. All three tiers must stop before hygen writes anything for them.
		const root = familyProject('inh-chain', (f) => {
			f['communication.yaml'] = f['communication.yaml']!.concat('\nemits: [no_such_event]\n');
		});
		const r = run(root, ['entity', 'new', '--all', '--force']);
		expect(r.status).not.toBe(0);
		for (const dir of ['communication-parts', 'email-communication-parts', 'transcript-communication-parts', 'meetings']) {
			expect(fs.existsSync(path.join(root, 'src/modules', dir))).toBe(false);
		}
	});

	it('a match: onto the entity\'s OWN enum lists its choices, and imports nothing for them', () => {
		const root = project('inh-self-match', {
			'node.yaml': [
				'entity:',
				'  name: node',
				'  plural: nodes',
				'fields:',
				'  kind: { type: enum, choices: [a, b], required: true }',
				'relationships:',
				'  parent:',
				'    type: belongs_to',
				'    target: node',
				'    foreign_key: parent_id',
				'    nullable: true',
				'    match: { parent_kind: kind }',
				'',
			].join('\n'),
		});
		const r = run(root, ['entity', 'new', '--all', '--force']);
		expect(r.status).toBe(0);
		const out = read(root, 'nodes/node.entity.ts');
		expect(out).toContain("parentKind: text('parent_kind', { enum: ['a', 'b'] })");
		expect(out).not.toContain('.enums');
		expect(out).not.toContain('.//');
	});

	it("M2's exception: the discriminator is the matched column, so nothing is derived", () => {
		const root = familyProject('inh-m2');
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const part = read(root, 'communication-parts/communication-part.entity.ts');
		expect(part).toContain(`kind: text('kind', { enum: [${KINDS}] }).notNull()`);
		expect(part).toContain('columns: [tCols.communicationId, tCols.kind, tCols.tenantId],');
		expect(part).not.toContain('communicationKind:');
		expect(part).toContain("unique('communication_parts_id_kind_uniq').on(tCols.id, tCols.kind)");
	});

	it('entity new <child>.yaml re-renders the base: a stale base table is brought current', () => {
		const root = familyProject('inh-one');
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const baseFile = path.join(root, 'src/modules/communications/communication.entity.ts');
		const fresh = fs.readFileSync(baseFile, 'utf8');
		fs.writeFileSync(baseFile, `${fresh}// stale\n`); // with its banner: without one it is the owner's, and --force keeps it (GIT-1)
		expect(run(root, ['entity', 'new', 'entities/meeting.yaml', '--force']).status).toBe(0);
		expect(fs.readFileSync(baseFile, 'utf8')).toBe(fresh);
	});

	it('a reference held to the tenant gives the same bytes in any order, one entity at a time or all at once', () => {
		const entity = (name: string, more = '') =>
			`entity: { name: ${name}, plural: ${name}s }\ntenant_scoped: true\nfields: { title: { type: string, required: true } }\n${more}`;
		const files = {
			'customer.yaml': entity('customer'),
			'order.yaml': entity('order', 'relationships:\n  customer: { type: belongs_to, target: customer, foreign_key: customer_id }\n'),
		};
		const tables = (...runs: string[][]) => {
			const root = project('key-order', files);
			for (const args of runs) expect(run(root, ['entity', 'new', ...args, '--force']).status).toBe(0);
			return ['customers/customer.entity.ts', 'orders/order.entity.ts'].map((f) => read(root, f));
		};
		const all = tables(['--all']);
		expect(all[0]).toContain("unique('customers_id_tenant_id_uniq').on(tCols.id, tCols.tenantId)");
		expect(all[1]).toContain('foreignColumns: [customers.id, customers.tenantId],');
		expect(tables(['entities/customer.yaml'], ['entities/order.yaml'])).toEqual(all);
		expect(tables(['entities/order.yaml'])).toEqual(all);
	});

	it('entity new <referrer>.yaml re-renders its match: target', () => {
		const root = familyProject('inh-two');
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const roleFile = path.join(root, 'src/modules/communication-participant-roles/communication-participant-role.entity.ts');
		const fresh = fs.readFileSync(roleFile, 'utf8');
		fs.writeFileSync(roleFile, `${fresh}// stale\n`); // with its banner: without one it is the owner's, and --force keeps it (GIT-1)
		expect(run(root, ['entity', 'new', 'entities/communication_participant.yaml', '--force']).status).toBe(0);
		expect(fs.readFileSync(roleFile, 'utf8')).toBe(fresh);
	});

	it('a base rendered with no child still carries its own unique(id, kind)', () => {
		const root = familyProject('inh-base-only', (f) => {
			for (const name of Object.keys(f)) if (name !== 'communication.yaml') delete f[name];
		});
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		expect(read(root, 'communications/communication.entity.ts')).toContain('communications_id_kind_uniq');
	});

	it('entity new refuses a cross-entity violation in the pre-flight, naming the entities', () => {
		const root = familyProject('inh-one-bad', (f) => {
			f['meeting.yaml'] = f['meeting.yaml']!.replace('inherits: communication', 'inherits: conversation');
		});
		const r = run(root, ['entity', 'new', 'entities/meeting.yaml', '--force']);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("R3 — 'meeting' inherits 'conversation'");
	});

	it('a violation stops the whole run, whatever --continue-on-error says: the barrels read the whole set', () => {
		const root = familyProject('inh-continue', (f) => {
			f['meeting.yaml'] = f['meeting.yaml']!.replace('inherits: communication', 'inherits: conversation');
		});
		const r = run(root, ['entity', 'new', '--all', '--force', '--continue-on-error']);
		expect(r.status).not.toBe(0);
		expect(fs.existsSync(path.join(root, 'src/modules'))).toBe(false);
	});
});

describe('natural_key: emits the upsert and nothing else (S4)', () => {
	const entity = (naturalKey: boolean) =>
		[
			'entity:',
			'  name: item',
			'  plural: items',
			'  pattern: Base',
			'fields:',
			'  source: { type: string, required: true }',
			'  external_id: { type: string, required: true }',
			'unique_indexes:',
			`  - fields: [source, external_id]${naturalKey ? '\n    natural_key: true' : ''}`,
			'',
		].join('\n');

	it('only the repository and the service differ with and without it: the one-statement upsert, no DDL', () => {
		const withKey = project('inh-nk-on', { 'item.yaml': entity(true) });
		const without = project('inh-nk-off', { 'item.yaml': entity(false) });
		expect(run(withKey, ['entity', 'new', '--all', '--force']).status).toBe(0);
		expect(run(without, ['entity', 'new', '--all', '--force']).status).toBe(0);
		const files = (root: string) => {
			const out: Record<string, string> = {};
			const walk = (dir: string) => {
				for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
					const full = path.join(dir, e.name);
					if (e.isDirectory()) walk(full);
					else out[path.relative(root, full)] = fs.readFileSync(full, 'utf8');
				}
			};
			walk(path.join(root, 'src'));
			return out;
		};
		const a = files(withKey);
		const b = files(without);
		expect(Object.keys(a).length).toBeGreaterThan(5);
		// The key is the unique index it already was (S2): the table, the DTOs and every other file are unchanged.
		// What it adds is `upsertByNaturalKey` (RFC-0006 §4.2), on the repository and forwarded by the service.
		const differing = Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]).sort();
		// ACCESS.md counts it (ACCESS-1): the upsert is one more operation `item.create` and `item.update` gate. The
		// permissions themselves are the same, so `permissions.ts` is not in the list.
		expect(differing).toEqual(['src/generated/ACCESS.md', 'src/modules/items/item.repository.ts', 'src/modules/items/item.service.ts']);
		const repository = a['src/modules/items/item.repository.ts']!;
		expect(repository).toContain('async upsertByNaturalKey(');
		expect(repository).toContain("this.upsertRow(input, { conflictTarget: ['source', 'externalId'] }, tx)");
		expect(b['src/modules/items/item.repository.ts']).not.toContain('upsertByNaturalKey');
	});

	// The read behind a refused upsert matches what the insert carried: `upsert.spec.ts`, on the runtime that holds it.
	it('a key column that can be empty (nulls_not_distinct: true, IDENT-1): one constraint, which the upsert names, the person last (UNIQUE-1)', () => {
		const base = [
			'entity: { name: item, plural: items }',
			'discriminator: kind',
			'behaviors: [user_tracking]',
			'fields:',
			'  user_id: { type: uuid, required: true }',
			'  kind: { type: enum, choices: [book, film], required: true }',
			'  source: { type: string, required: true }',
			'  group_key: { type: string }',
			'unique_indexes:',
			'  - fields: [source, group_key]',
			'    natural_key: true',
			'    nulls_not_distinct: true',
			'',
		].join('\n');
		const child = ['entity: { name: book, plural: books }', 'inherits: item', 'fields:', '  pages: { type: integer }', ''].join('\n');
		const root = project('inh-nk-optional', { 'item.yaml': base, 'book.yaml': child });
		const r = run(root, ['entity', 'new', '--all', '--force']);
		expect(`${r.status} ${r.status === 0 ? '' : r.out}`).toBe('0 ');
		const read = (rel: string) => fs.readFileSync(path.join(root, 'src/modules', rel), 'utf8');
		expect(read('items/item.entity.ts')).toContain(
			"unique('items_source_group_key_uniq').on(tCols.source, tCols.groupKey, tCols.userId).nullsNotDistinct()",
		);
		expect(read('items/item.repository.ts')).toContain("this.upsertRow(input, { conflictTarget: ['source', 'groupKey', 'userId'], emptyValuesEqual: true }, tx, { rewrite: via === PAIR_TOUCH })");
	});

	it("a base whose user is its owner's (a part, USER-1): its upsert is the runtime's, which reads the owner's scope from `behaviors`", () => {
		const root = project('inh-nk-part', {
			'binder.yaml': ['entity: { name: binder, plural: binders }', 'behaviors: [user_tracking]', 'fields:', '  title: { type: string }', ''].join('\n'),
			'item.yaml': [
				'entity: { name: item, plural: items }',
				'discriminator: kind',
				'fields:',
				'  kind: { type: enum, choices: [book, film], required: true }',
				'  source: { type: string, required: true }',
				'relationships:',
				'  binder: { type: part_of, target: binder, foreign_key: binder_id, inverse: items }',
				'unique_indexes:',
				'  - { fields: [source], natural_key: true, user: false }',
				'',
			].join('\n'),
			'book.yaml': ['entity: { name: book, plural: books }', 'inherits: item', 'fields:', '  pages: { type: integer }', ''].join('\n'),
		});
		const r = run(root, ['entity', 'new', '--all', '--force']);
		expect(`${r.status} ${r.status === 0 ? '' : r.out}`).toBe('0 ');
		const text = (rel: string) => fs.readFileSync(path.join(root, 'src/modules', rel), 'utf8');
		const imported = (file: string) => /import \{ ([^}]*) \} from '[^']*\/inheritance';/.exec(file)![1]!.split(', ');
		const item = text('items/item.repository.ts');
		expect(item).toContain('userTracking: false,');
		// What the guard and the read behind it are: `upsert.spec.ts`, on the runtime that holds them.
		expect(item).toContain('ownerScope: ITEMS_SCOPE.ownerScope,');
		expect(item).toContain("protected override readonly discriminator = 'kind';");
		expect(item).toContain("this.upsertRow(input, { conflictTarget: ['source'] }, tx, { rewrite: via === PAIR_TOUCH })");
		// The child's own conflict carries it too, on a savepoint: its base's row is written first.
		const book = text('books/book.repository.ts');
		expect(book).toContain("setWhere: and(this.scopeAnd(), this.differs(this.comparedColumns(own, ['id']))),");
		expect(imported(book)).toEqual(expect.arrayContaining(['inSavepointAgain', 'OutOfScopeWriteError']));
	});
});

describe('rendering an owner of a list alone (choices_of:, ENUM-1)', () => {
	const entity = (name: string, field: string) =>
		`entity:\n  name: ${name}\n  plural: ${name}s\nfields:\n  status:\n    type: enum\n    ${field}\n    required: true\n`;

	it("re-renders the borrower, whose check holds the new choice", () => {
		const root = project('choices-of-alone', {
			'invoice.yaml': entity('invoice', 'choices: [draft, sent]'),
			'payment.yaml': entity('payment', 'choices_of: invoice.status'),
		});
		expect(run(root, ['entity', 'new', '--all', '--force']).status).toBe(0);
		fs.writeFileSync(path.join(root, 'entities/invoice.yaml'), entity('invoice', 'choices: [draft, sent, paid]'));
		const r = run(root, ['entity', 'new', 'entities/invoice.yaml', '--force']);
		expect(r.status).toBe(0);
		expect(fs.readFileSync(path.join(root, 'src/modules/payments/payment.entity.ts'), 'utf8')).toContain(
			"check('payments_status_in', sql`${tCols.status} IN ('draft', 'sent', 'paid')`)",
		);
	});
});
