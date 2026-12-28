/**
 * Which entity is the tenant itself (TEN-2, `docs/specs/TEN-2.md`): the one the tenant column points at. A requester reads and
 * changes the one row of it that is their tenant, so its scope is its own `id` (`entityScope`, `src/emitters/relations/scope.ts`).
 * No YAML key says which it is. This is the one derivation, and every reader calls it.
 *
 * It asks three questions in order and stops at the first that has an answer. A key is a `belongs_to`, a `part_of`, a
 * `cardinality: one` role, or a field's `foreign_key: households.id`:
 *
 *   1. What does a `tenant_scoped` entity's key over its tenant column point at?
 *   2. What does any other entity's key over a column of that name point at? (Identity's `workspace`, through `membership`.)
 *   3. Is an entity named as the column is (`household` for `household_id`)? No key says so, and it can't be guessed: refused. One that is
 *      `tenant_scoped` over another column (an `organization` with a `tenant_id`) is not asked about: its rows are a tenant's already.
 *
 * Each is asked for each tenant column. None of these, or a key onto a table no entity here owns: the tenant is outside the app. So it
 * is when no entity is `tenant_scoped` and `tenancy.column` is the default: a rental app's `tenant` is a person who rents.
 *
 * Its own module beside `tenancy.ts`, which `inheritance.ts` imports: this reads both. Imports only the shipped `src/` tree,
 * as `tenancy.ts` does: the hygen prompts reach it through the scope.
 */

import { sqlTableName, type TableNamingSource } from '../config/table-naming.js';
import { deriveRoleRelationships, type RoleDefinition } from '../roles/derive.js';
import { inheritsOf } from './inheritance.js';
import { holdsKey, ownsTarget } from './relationship-kinds.js';
import { DEFAULT_TENANT_COLUMN, memberTenantColumn, type TenancyEntityInput, type TenantScopedDeclaration } from './tenancy.js';
import { userColumnOf } from './user-column.js';

/** The column a tenant's own table is scoped on. No entity may declare it as its tenant column (`resolveTenancy`), so it means nothing else. */
export const TENANT_ENTITY_COLUMN = 'id';

/** What this reads of a definition: raw YAML and the parsed one both satisfy it. */
export interface TenantEntitySource {
	/** Its table's name, and the patterns whose behaviors `userColumnOf` reads. */
	entity: TableNamingSource & NonNullable<TenancyEntityInput['entity']>;
	tenant_scoped?: TenantScopedDeclaration;
	/** `seen_through` (PEOPLE-1) says who reads its rows, so nothing is asked of whose they are. */
	seen_through?: string | null;
	inherits?: string | { base: string; as?: string };
	fields?: Readonly<Record<string, { foreign_key?: string } | null | undefined>> | null;
	relationships?: Readonly<Record<string, { type?: string | null; target?: string; foreign_key?: string } | null | undefined>> | null;
	roles?: Record<string, RoleDefinition> | null;
	behaviors?: TenancyEntityInput['behaviors'];
}

/** Both are the project's, resolved by the caller. Required: a missing prefix would find no table, and the tenant would read as outside the app. */
export interface TenancyProject {
	/** `tenancy.column`. */
	readonly tenancyColumn: string;
	/** `tables.prefix`: a field's `foreign_key:` names the SQL table. */
	readonly tablePrefix: string;
}

/** The project's tenancy with the question answered, for what reads parsed entities (`validateTenancy` gives it). */
export interface ProjectTenant {
	/** `tenancy.column`. */
	readonly tenancyColumn: string;
	/** The entity that is the tenant itself; `null` when the tenant is outside the app, or can't be told. */
	readonly tenantEntity: string | null;
}

/** What `placeInTenant` reads of a definition: raw YAML and the parsed one both satisfy it. */
export type TenantKinSource = Pick<TenantEntitySource, 'inherits' | 'relationships'>;

/**
 * Where an entity stands to the tenant's own: `itself` (or a kind of it, which shares its row), a `part` of it at any depth, or
 * `null` for neither. Neither of the first two needs a tenant column to be read only by its own tenant.
 */
export function placeInTenant(name: string, tenant: string | null, definitionOf: (name: string) => TenantKinSource | null | undefined): 'itself' | 'part' | null {
	if (tenant === null) return null;
	const baseOf = (d: TenantKinSource | null | undefined) => (!d ? undefined : inheritsOf(d as Parameters<typeof inheritsOf>[0])?.base);
	const isTenant = (n: string) => n === tenant || baseOf(definitionOf(n)) === tenant;
	const isPart = (n: string, seen: readonly string[]): boolean => {
		if (isTenant(n)) return true;
		if (seen.includes(n)) return false;
		const own = definitionOf(n);
		const holders = [own, definitionOf(baseOf(own) ?? '')];
		const owners = holders.flatMap((d) => Object.values(d?.relationships ?? {}).flatMap((r) => (r?.target && ownsTarget(r) ? [r.target] : [])));
		return owners.some((owner) => isPart(owner, [...seen, n]));
	};
	return isTenant(name) ? 'itself' : isPart(name, []) ? 'part' : null;
}

/** Something that keeps the question from having one answer. */
export interface TenantEntityProblem {
	/** The entity whose YAML it is about. */
	readonly entity: string;
	readonly type: 'tenant_entity_two_answers' | 'tenant_entity_unsaid' | 'tenant_entity_other_column' | 'tenant_entity_scoped' | 'tenant_entity_kind';
	readonly message: string;
}

export type TenantEntity =
	/** `because` names the key that says so: `task.relationships.household`. */
	| { readonly kind: 'entity'; readonly name: string; readonly because: string }
	/** `because` is the reason in words, as `project access` prints it. */
	| { readonly kind: 'outside'; readonly because: string }
	| { readonly kind: 'refused'; readonly problems: readonly TenantEntityProblem[] };

/** One foreign key, and what it points at: an entity of the set, or a table none of them owns. */
interface Key {
	readonly holder: TenantEntitySource;
	/** Its place in the YAML: `task.relationships.household`, `task.fields.household_id`. */
	readonly path: string;
	readonly column: string;
	readonly target: { readonly entity: string } | { readonly table: string };
	readonly targetColumn: string;
}

const quoted = (names: Iterable<string>): string => [...new Set(names)].map((n) => `'${n}'`).join(' and ');

/** The set with the lookups both readers here need. */
function readSet(definitions: Iterable<TenantEntitySource>, project: TenancyProject) {
	const all = [...definitions];
	const byName = new Map(all.map((d) => [d.entity.name, d]));
	const ownerOfTable = new Map(all.map((d) => [sqlTableName(d.entity, project.tablePrefix), d.entity.name]));
	const baseOf = (d: TenantEntitySource) => byName.get(inheritsOf(d as Parameters<typeof inheritsOf>[0])?.base ?? '');
	const tenantColumnOf = (d: TenantEntitySource) => memberTenantColumn(d.tenant_scoped, baseOf(d)?.tenant_scoped, project.tenancyColumn);

	const keysOf = (holder: TenantEntitySource): Key[] => {
		const { name } = holder.entity;
		const keys: Key[] = [];
		const relationships = { relationships: holder.relationships ?? {}, roles: deriveRoleRelationships(holder.roles) };
		for (const [block, declared] of Object.entries(relationships)) {
			for (const [rel, r] of Object.entries(declared)) {
				if (!r?.target || !r.foreign_key || !holdsKey(r)) continue;
				const target = byName.has(r.target) ? { entity: r.target } : { table: r.target };
				keys.push({ holder, path: `${name}.${block}.${rel}`, column: r.foreign_key, target, targetColumn: 'id' });
			}
		}
		for (const [column, field] of Object.entries(holder.fields ?? {})) {
			if (!field?.foreign_key) continue;
			const [table = '', targetColumn = 'id'] = field.foreign_key.split('.');
			const owner = ownerOfTable.get(table);
			keys.push({ holder, path: `${name}.fields.${column}`, column, target: owner === undefined ? { table } : { entity: owner }, targetColumn });
		}
		return keys;
	};
	return { all, byName, baseOf, tenantColumnOf, keysOf };
}

/** The tenant's own entity, that the tenant is outside the app, or why neither can be said. `definitions` is the whole set. */
export function tenantEntityOf(definitions: Iterable<TenantEntitySource>, project: TenancyProject): TenantEntity {
	const { all, byName, tenantColumnOf, keysOf } = readSet(definitions, project);
	const columns = tenantColumnsOf(all, tenantColumnOf, project);
	if (columns.size === 0) return { kind: 'outside', because: "no entity is 'tenant_scoped'" };

	// Each column is asked for by itself: one that has its answer doesn't say what another points at.
	const keys = all.flatMap(keysOf);
	const answersOf = (column: string): Key[] => {
		const over = keys.filter((k) => k.column === column);
		const ofItsRows = over.filter((k) => tenantColumnOf(k.holder) === column);
		return ofItsRows.length > 0 ? ofItsRows : over.filter((k) => tenantColumnOf(k.holder) === null);
	};
	const byColumn = new Map([...columns].map((column) => [column, answersOf(column)]));
	const answers = [...byColumn.values()].flat();
	const tenant = answers.length > 0 ? answered(answers, byName, tenantColumnOf) : null;

	const problems = [...byColumn].flatMap(([column, found]): TenantEntityProblem[] => {
		const name = column.replace(/_id$/, '');
		const named = byName.get(name);
		if (found.length > 0 || named === undefined || ![null, column].includes(tenantColumnOf(named))) return [];
		const key = (target: string) => `'relationships: { ${target}: { type: belongs_to, target: ${target}, foreign_key: ${column} } }' on one 'tenant_scoped' entity`;
		const said = tenant?.kind === 'entity' ? tenant.name : null;
		if (said === name) return [];
		return [
			{
				entity: name,
				type: 'tenant_entity_unsaid',
				message:
					said === null
						? `Is '${name}' the tenant? The tenant column is '${column}', and no key over it says what it points at. If it is, write ` +
							`${key(name)}: '${name}' is then read and changed only by its own tenant. If it isn't, rename the entity or the column.`
						: `'${column}' is a tenant column too, and no key over it says what it points at. The tenant is '${said}', and an app has one. If '${column}' holds a ` +
							`'${said}', write ${key(said)}. If it holds the '${name}' a row is of, it is no tenant column: take it out of 'tenant_scoped' (or of 'tenancy.column').`,
			},
		];
	});
	if (problems.length > 0) return { kind: 'refused', problems: [...(tenant?.kind === 'refused' ? tenant.problems : []), ...problems] };
	return tenant ?? { kind: 'outside', because: `no key over ${quoted(columns)} points at an entity` };
}

/**
 * The columns that say whose a row is: each `tenant_scoped` entity's, and the one `tenancy.column` names. The default isn't one by
 * itself: an app that says nothing of tenants may have a `tenant_id` that is a person who rents.
 */
function tenantColumnsOf(all: readonly TenantEntitySource[], tenantColumnOf: (d: TenantEntitySource) => string | null, project: TenancyProject): Set<string> {
	const named = project.tenancyColumn === DEFAULT_TENANT_COLUMN ? [] : [project.tenancyColumn];
	return new Set([...all.flatMap((d) => tenantColumnOf(d) ?? []), ...named]);
}

/** What the keys that answer one question say together. */
function answered(
	keys: readonly Key[],
	byName: ReadonlyMap<string, TenantEntitySource>,
	tenantColumnOf: (d: TenantEntitySource) => string | null,
): TenantEntity {
	const said = new Map<string, Key[]>();
	for (const key of keys) {
		const what = 'entity' in key.target ? `'${key.target.entity}'` : `the table '${key.target.table}', which no entity here owns`;
		said.set(what, [...(said.get(what) ?? []), key]);
	}
	const first = keys.find((k) => 'entity' in k.target);
	if (first === undefined) return { kind: 'outside', because: `'${keys[0]!.path}' points at ${[...said.keys()][0]}` };
	const name = (first.target as { entity: string }).entity;
	const problems: TenantEntityProblem[] = [];
	if (said.size > 1) {
		const each = [...said].map(([what, [key]]) => `${what} ('${key!.path}', column '${key!.column}')`);
		problems.push({
			entity: first.holder.entity.name,
			type: 'tenant_entity_two_answers',
			message: `The tenant column points at ${each.join(' and at ')}. A requester has one tenant id, and it can't be the id of both. Point every tenant column at one of them.`,
		});
	}
	for (const key of keys.filter((k) => 'entity' in k.target && k.targetColumn !== 'id')) {
		problems.push({
			entity: key.holder.entity.name,
			type: 'tenant_entity_other_column',
			message:
				`'${key.path}' is over the tenant column '${key.column}' and points at '${key.targetColumn}' of '${name}'. A tenant is named by its 'id': ` +
				`point the key at it, or nobody can tell which '${name}' is the requester's.`,
		});
	}
	if (problems.length > 0) return { kind: 'refused', problems };

	const tenant = byName.get(name)!;
	const is = `'${name}' is the tenant itself ('${first.path}' points at it over the tenant column '${first.column}')`;
	const base = inheritsOf(tenant as Parameters<typeof inheritsOf>[0])?.base;
	if (base !== undefined) {
		problems.push({
			entity: name,
			type: 'tenant_entity_kind',
			message: `${is}, but it is a kind ('inherits: ${base}'), and the other kinds of '${base}' are no tenants. Point the tenant column at '${base}', or make '${name}' an entity of its own.`,
		});
	} else if (tenantColumnOf(tenant) !== null) {
		problems.push({
			entity: name,
			type: 'tenant_entity_scoped',
			message: `${is}, so it can't also be 'tenant_scoped': its own 'id' says whose row it is. Remove 'tenant_scoped' from it.`,
		});
	}
	return problems.length > 0 ? { kind: 'refused', problems } : { kind: 'entity', name, because: first.path };
}

/**
 * The tenant's own entity by name, or `null` when the tenant is outside the app. Throws when neither can be said: whatever reads a
 * scope must not print that table unscoped because it couldn't tell (`validateTenancy` has said it by then, on every way in).
 */
export function tenantEntityName(definitions: Iterable<TenantEntitySource>, project: TenancyProject): string | null {
	const tenant = tenantEntityOf(definitions, project);
	if (tenant.kind === 'refused') throw new Error(`[codegen] ${tenant.problems.map((p) => p.message).join(' ')}`);
	return tenant.kind === 'entity' ? tenant.name : null;
}

/** An entity that says nothing of whose its rows are, in an app with tenants, so every tenant reads them. */
export interface SharedWithEveryTenant {
	/** The entity that has to say it: the open one, or its base, whose answer a kind's is. */
	readonly entity: string;
	/** What is open, and the two answers. */
	readonly message: string;
}

/**
 * The entities every tenant reads, that don't write `tenant_scoped` at all; `tenant_scoped: false` is an answer. Any entity, not
 * only one with a key onto the tenant's own: a table may be a tenant's by a plain column, by the other side's `has_many`, by a row
 * between them, or be the tenant itself where no key says so, and none of these can be told from a table that is shared on purpose.
 *
 * Not one that is asked already (a key onto a tenant's row, KEY-1), or whose rows something else holds: a part follows its owner, and `user_tracking` its user (unless a key says
 * the rows are a tenant's too). Nothing is asked of an app with no tenants: no entity is `tenant_scoped`, and `tenancy.column`
 * is left as it comes.
 */
export function silentAboutTheirTenant(definitions: Iterable<TenantEntitySource>, project: TenancyProject): SharedWithEveryTenant[] {
	const { all, byName, baseOf, tenantColumnOf, keysOf } = readSet(definitions, project);
	const tenant = tenantEntityOf(all, project);
	if (tenant.kind === 'refused' || tenantColumnsOf(all, tenantColumnOf, project).size === 0) return [];
	const itself = tenant.kind === 'entity' ? tenant.name : null;

	const found = new Map<string, SharedWithEveryTenant>();
	const say = (entity: string, message: string) => void (found.has(entity) || found.set(entity, { entity, message }));
	for (const d of all) {
		const says = baseOf(d) ?? d;
		if ((says.tenant_scoped ?? undefined) !== undefined || (says.seen_through ?? undefined) !== undefined || placeInTenant(d.entity.name, itself, (n) => byName.get(n)) !== null) continue;
		const { name } = says.entity;
		const open = `every tenant reads every '${name}'`;
		const ifMeant = "or 'tenant_scoped: false' if they are meant for all of them.";
		const key = keysOf(d).find((k) => 'entity' in k.target && k.target.entity === itself);
		if (key !== undefined) {
			const scoped = key.column === project.tenancyColumn ? "'tenant_scoped: true'" : `'tenant_scoped: true' (or '{ column: ${key.column} }', when that column says whose the row is)`;
			say(name, `${open}: '${key.path}' points at '${itself}', the tenant, and nothing says whose the rows are. Write ${scoped} and each tenant reads its own, ${ifMeant}`);
			continue;
		}
		// One with a key onto a tenant's row is asked by KEY-1, which refuses it until it writes `tenant_scoped` or `cross_tenant: true`.
		const asked = keysOf(d).some((k) => 'entity' in k.target && tenantColumnOf(byName.get(k.target.entity)!) !== null);
		const followsAnother = Object.values(says.relationships ?? {}).some((r) => r?.target !== undefined && ownsTarget(r));
		if (asked || followsAnother || userColumnOf(says) !== null) continue;
		say(name, `${open}, and nothing says whose the rows are. Write 'tenant_scoped: true' and each tenant reads its own, ${ifMeant}${itself === null ? ifTheTenant(name) : ''}`);
	}
	return [...found.values()];

	/** The tenant's own entity can be the open one: only a key over the tenant column says which it is, and none does. */
	function ifTheTenant(name: string): string {
		const other = all.flatMap(keysOf).find((k) => 'entity' in k.target && k.target.entity === name && ![null, k.column].includes(tenantColumnOf(k.holder)));
		if (other === undefined) {
			return ` If '${name}' is the tenant itself, say so on one 'tenant_scoped' entity: a 'belongs_to' onto '${name}' over the tenant column ('${project.tenancyColumn}', which 'tenancy.column' names).`;
		}
		return (
			` If '${name}' is the tenant itself, two columns say whose a '${other.holder.entity.name}' is: '${tenantColumnOf(other.holder)}', the tenant column, and '${other.column}', by which ` +
			`'${other.path}' points at '${name}'. Write 'tenancy: { column: ${other.column} }' in codegen.config.yaml, and there is one.`
		);
	}
}
