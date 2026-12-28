/**
 * The keys an entity's relationships hold (KEY-1, `docs/specs/KEY-1.md`): which columns each foreign key carries beside its
 * reference, what the key is called, what an emptied reference clears, and which of those columns can be NULL. The ONE
 * derivation: the table's constraint block, the parents' `unique(id, …)`, the cross-entity validator and the steps after the
 * schema (DATABASE-1) all read it.
 *
 * A key is the reference, then its `match:` columns, then the tenant. The tenant is there when both entities are
 * tenant-scoped and the relationship doesn't say `cross_tenant: true`: Postgres then refuses a row that points into another
 * tenant. A key with nothing beside the reference is the single-column `.references()` it always was, and has no name here.
 *
 * **The reference is always the first column.** The answer to a refused write names that column and no other
 * (`runtime/db-constraint-errors.ts`), because the caller sent it and may not have sent the rest.
 *
 * Hygen-safe: reached from `entity-locals.js` and `templates/_shared/inheritance.mjs`; it imports only modules that ship in
 * the package's `files`.
 */

import { createHash } from 'node:crypto';

import { MATCH_CHECK_NEEDS, MATCH_CHECK_SUFFIX } from '../../../runtime/db-constraint-errors.js';
import { deriveRoleRelationships, type RoleDefinition } from '../../roles/derive.js';
import { fieldColumnNullable, foreignKeyColumnNullable, type FieldNullabilityDeclaration } from '../../schema/field-nullability.js';
import { inheritsOf, matchPairsOf } from '../../schema/inheritance.js';
import { keyPairsOf } from '../../schema/parts.js';
import { holdsKey, onDeleteOf, type RelationshipOnDelete } from '../../schema/relationship-kinds.js';
import { memberTenantColumn, resolveTenancy, type TenancyEntityInput } from '../../schema/tenancy.js';
import { userColumnOf } from '../../schema/user-column.js';
import { onDeleteAction, type ReferentialAction } from './on-delete.js';

/** One key-holding relationship as the YAML declares it, a `cardinality: one` role included. */
export interface KeyRelationship {
	readonly type: string;
	readonly target: string;
	readonly foreign_key: string;
	readonly nullable?: boolean | null;
	readonly on_delete?: RelationshipOnDelete | null;
	readonly match?: readonly string[] | Readonly<Record<string, string>> | null;
	readonly cross_tenant?: true | null;
}

/** What this reads of an entity's YAML: the document the templates hold, or the schema's parsed definition. */
export interface KeyDefinition extends TenancyEntityInput {
	readonly entity: { readonly name: string; readonly pattern?: string | null; readonly patterns?: string[] | null };
	readonly inherits?: string | { readonly base: string; readonly as?: string };
	readonly discriminator?: string;
	readonly roles?: Record<string, RoleDefinition> | null;
}

/** The entity set a key is derived over: a key's other end is another file. */
export interface KeyContext {
	readonly definition: (name: string) => KeyDefinition | null | undefined;
	/** The project's `tenancy.column`. */
	readonly tenancyColumn: string;
}

/** One relationship's foreign key. */
export interface EntityKey {
	/** The relationship's (or role's) name. */
	readonly relationship: string;
	readonly target: string;
	/** The reference itself: the column the caller writes. */
	readonly column: string;
	/**
	 * That column is `<relationship>_id`, so the key's name says it already. A role's default, `<role>_<target>_id`, is not: it
	 * changes with the target.
	 */
	readonly usual: boolean;
	readonly nullable: boolean;
	/** The columns beside it, `[local, target's]`: the `match:` pairs, then the tenant. Empty: a single-column key. */
	readonly beside: ReadonlyArray<readonly [string, string]>;
	/** Whether a `match:` put columns beside the reference. Without one, what is beside it is the tenant alone. */
	readonly matched: boolean;
	readonly onDelete: ReferentialAction;
	/** `cascade` when a column beside the reference holds a kind (ENUM-1); `null` otherwise. */
	readonly onUpdate: 'cascade' | null;
	/** `on_delete: set_null` over several columns empties the reference alone. `null` when the plain action is already right. */
	readonly clears: readonly string[] | null;
	/** The columns beside a nullable reference that can be NULL: Postgres skips a key with a NULL in it, so each needs a CHECK. */
	readonly needs: readonly string[];
}

/**
 * Every key-holding relationship of an entity, its to-one roles after the declared ones. The templates hand a definition
 * whose roles are already merged in (`prompt.js`); a name that is there is not added twice.
 */
export function keyRelationships(def: Pick<KeyDefinition, 'roles'> & { relationships?: unknown }): Array<[string, KeyRelationship]> {
	const declared = (def.relationships ?? {}) as Record<string, KeyRelationship>;
	const roles = Object.entries(deriveRoleRelationships(def.roles ?? undefined)).filter(([name]) => !(name in declared));
	return [...Object.entries(declared), ...(roles as Array<[string, KeyRelationship]>)].filter(([, rel]) => rel && holdsKey(rel));
}

/** An entity's tenant column by name: its own, or its base's for a family child. `null` when it is not tenant-scoped. */
export function tenantColumnIn(def: KeyDefinition, ctx: KeyContext): string | null {
	const base = inheritsOf(def as never);
	return memberTenantColumn(def.tenant_scoped, base ? ctx.definition(base.base)?.tenant_scoped : undefined, ctx.tenancyColumn);
}

/** The columns a relationship's key carries beside `id`, with both ends' tenant looked up (`keyPairsOf`, the one rule). */
export function keyPairsIn(def: KeyDefinition, rel: KeyRelationship, ctx: KeyContext): Array<[string, string]> {
	const target = rel.target === def.entity.name ? def : ctx.definition(rel.target);
	return keyPairsOf(rel, { own: tenantColumnIn(def, ctx), target: target ? tenantColumnIn(target, ctx) : null });
}

/**
 * Whether a column of this entity's table can be NULL, by whatever declares it. `null`: nothing declares it, so a `match:`
 * derives it from the target.
 */
export function declaredColumnNullable(def: KeyDefinition, column: string, ctx: KeyContext): boolean | null {
	const base = inheritsOf(def as never);
	const tenant = column === tenantColumnIn(def, ctx);
	// A family child's copies of its base's tenant and kind are always NOT NULL (R10).
	if (base !== null && (tenant || column === ctx.definition(base.base)?.discriminator)) return false;
	// With the roles merged in: one of them may be what carries the tenant.
	if (tenant) return resolveTenancy(def.entity.name, { ...def, relationships: Object.fromEntries(keyRelationships(def)) }, ctx.tenancyColumn)!.nullable;
	const field = def.fields?.[column] as FieldNullabilityDeclaration | null | undefined;
	for (const [, rel] of keyRelationships(def)) {
		if (rel.foreign_key === column) return foreignKeyColumnNullable(rel.nullable, field ?? undefined);
	}
	if (field) return column === def.discriminator ? false : fieldColumnNullable(field);
	// The one `user_tracking` adds is required (USER-1).
	return userColumnOf(def)?.column === column ? false : null;
}

/** Whether a reference can be NULL: the relationship's own `nullable:`, else its field's. */
const referenceNullable = (def: KeyDefinition, rel: KeyRelationship): boolean =>
	foreignKeyColumnNullable(rel.nullable, (def.fields?.[rel.foreign_key] ?? undefined) as FieldNullabilityDeclaration | undefined);

/**
 * Whether a column of a key can be NULL. One the entity declares says so itself. A derived one is shared by every
 * relationship that matches it, and is NOT NULL as soon as one of them is required: a NULL in it would switch that key off.
 */
export function keyColumnNullable(def: KeyDefinition, column: string, ctx: KeyContext): boolean {
	const declared = declaredColumnNullable(def, column, ctx);
	if (declared !== null) return declared;
	return keyRelationships(def)
		.filter(([, rel]) => matchPairsOf(rel).some(([local]) => local === column))
		.every(([, rel]) => referenceNullable(def, rel));
}

/**
 * Whether a column holds a family's kind: the discriminator, a child's copy of it, a `choices_of:` it, or a column a
 * `match:` copies from one that does. A key over such a column follows a rename of the kind (ENUM-1).
 */
function columnCarriesKind(def: KeyDefinition, column: string, ctx: KeyContext, seen: ReadonlySet<string> = new Set()): boolean {
	const at = `${def.entity.name}.${column}`;
	if (seen.has(at)) return false;
	if (def.discriminator === column) return true;
	const base = inheritsOf(def as never);
	if (base !== null && ctx.definition(base.base)?.discriminator === column) return true;
	const [owner, ownerField] = ((def.fields?.[column] as { choices_of?: string } | undefined)?.choices_of ?? '.').split('.');
	if (ownerField && ctx.definition(owner!)?.discriminator === ownerField) return true;
	return keyRelationships(def).some(([, rel]) =>
		matchPairsOf(rel).some(([local, target]) => {
			if (local !== column) return false;
			const to = rel.target === def.entity.name ? def : ctx.definition(rel.target);
			return to !== null && to !== undefined && columnCarriesKind(to, target, ctx, new Set([...seen, at]));
		}),
	);
}

/** An entity's keys, one per key-holding relationship, in declaration order (roles after the relationships they join). */
export function deriveEntityKeys(def: KeyDefinition, ctx: KeyContext): EntityKey[] {
	return keyRelationships(def).map(([name, rel]) => {
		const beside = keyPairsIn(def, rel, ctx);
		const nullable = referenceNullable(def, rel);
		const onDelete = onDeleteAction(onDeleteOf(rel) ?? undefined);
		const to = rel.target === def.entity.name ? def : ctx.definition(rel.target);
		const carriesKind = to !== null && to !== undefined && beside.some(([, target]) => columnCarriesKind(to, target, ctx));
		return {
			relationship: name,
			target: rel.target,
			column: rel.foreign_key,
			usual: rel.foreign_key === `${name}_id`,
			nullable,
			beside,
			matched: matchPairsOf(rel).length > 0,
			onDelete,
			onUpdate: carriesKind ? 'cascade' : null,
			clears: onDelete === 'set null' && beside.length > 0 ? [rel.foreign_key] : null,
			needs: nullable ? beside.map(([local]) => local).filter((local) => keyColumnNullable(def, local, ctx)) : [],
		};
	});
}

/** Eight hex characters that stand for a text, where a name has no room for the text itself. */
const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 8);

/** `full` when the database keeps it whole, else `short`. `null`: the database has no limit, so the full name always fits. */
const fitting = (full: string, short: () => string, maxBytes: number | null): string =>
	maxBytes === null || Buffer.byteLength(full) <= maxBytes ? full : short();

/**
 * A composite key's name. `<table>_<relationship>_fk` when only the tenant is beside the reference; with a `match:`, every
 * column beside it is in the name, the tenant too, and the target's where it is called something else. The reference's own
 * column is in it when it isn't the usual one.
 *
 * **A key whose columns change must be a new key.** drizzle-kit drops a key whose name is gone before it drops a unique, and
 * alters one that kept its name after. Under one name for both, the parent's old `unique(id, …)` would go first, and Postgres
 * refuses that while the key needs it. A reference that moves to another column has the same trouble from the other end: the old
 * column's drop takes the key along, and dropping the key after that fails. So a `match:` added or taken away, a tenant that
 * joins or leaves one, and another `foreign_key:` each make another name.
 *
 * The hash is over the pairs themselves: joined by `_`, `{ region: zone }` and `[region, zone]` read the same.
 */
export function keyName(table: string, key: Pick<EntityKey, 'relationship' | 'column' | 'usual' | 'beside' | 'matched'>, maxBytes: number | null): string {
	const name = (columns: string) => `${table}_${key.relationship}${columns}_fk`;
	const own = key.usual ? [] : [key.column];
	const beside = key.matched ? key.beside : [];
	if (own.length + beside.length === 0) return name('');
	const text = [...own, ...beside.map(([local, target]) => (local === target ? local : `${local}_${target}`))].join('_');
	const exact = [...own.map((column) => `${column}:id`), ...beside.map((pair) => pair.join(':'))].join(',');
	return fitting(name(`_${text}`), () => name(`_${shortHash(exact)}`), maxBytes);
}

/**
 * The name of the `unique(id, …)` a referrer's key points at. It lists its columns, so a referrer can push it over the
 * database's limit, and the parent's author can neither shorten it nor see why. `id` is the primary key, so this unique never
 * refuses a row and nobody reads its name: only then its columns are eight hex characters.
 */
export function uniqueTargetName(table: string, columns: readonly string[], maxBytes: number | null): string {
	const text = columns.join('_');
	return fitting(`${table}_id_${text}_uniq`, () => `${table}_id_${shortHash(text)}_uniq`, maxBytes);
}

/** The CHECK that holds an enum column to its choices (`./choices.ts`). Its name only has to be free on its table. */
export function choiceCheckName(table: string, column: string, maxBytes: number | null): string {
	return fitting(`${table}_${column}_in`, () => `${table}_${shortHash(column)}_in`, maxBytes);
}

/**
 * The CHECK a numeric column is held to (`./range.ts`). Codegen adds it to every decimal, so a long name must not stop an app:
 * first the column becomes eight hex characters, then the table too.
 */
export function rangeCheckName(table: string, column: string, maxBytes: number | null): string {
	const name = (t: string, c: string) => `${t}_${c}_range_check`;
	const short = () => fitting(name(table, shortHash(column)), () => name(shortHash(table), shortHash(column)), maxBytes);
	return fitting(name(table, column), short, maxBytes);
}

/**
 * The CHECK that keeps a set reference from skipping its key over one column that can be NULL. Named for the reference, so the
 * answer to a refused write names it, and for the column: drizzle-kit doesn't notice a CHECK whose text changed, so two
 * columns must never share one name.
 */
export function neededColumnCheckName(table: string, reference: string, column: string, maxBytes: number | null): string {
	const name = (needed: string) => `${table}_${reference}${MATCH_CHECK_NEEDS}${needed}${MATCH_CHECK_SUFFIX}`;
	return fitting(name(column), () => name(shortHash(column)), maxBytes);
}

/** One of the composite keys that tie a family child to its base's row, both on the shared `id`. */
export interface FamilyKey {
	/** What it holds to the base's row. */
	readonly holds: 'kind' | 'tenant';
	readonly name: string;
	readonly columns: readonly string[];
	readonly targetColumns: readonly string[];
	readonly onUpdate: 'cascade' | null;
}

/**
 * The keys a family child holds onto its base's row (RFC-0006 §2.1, §2.2): its kind is the base's, and its tenant is the
 * base's. Empty for any other entity.
 */
export function familyKeys(def: KeyDefinition, table: string, ctx: KeyContext): FamilyKey[] {
	const child = inheritsOf(def as never);
	if (child === null) return [];
	const kind = ctx.definition(child.base)?.discriminator;
	const tenant = tenantColumnIn(def, ctx);
	const on = (holds: FamilyKey['holds'], name: string, column: string): FamilyKey => ({
		holds,
		name,
		columns: ['id', column],
		targetColumns: ['id', column],
		onUpdate: holds === 'kind' ? 'cascade' : null,
	});
	return [
		...(typeof kind === 'string' ? [on('kind', `${table}_${child.base}_${kind}_fk`, kind)] : []),
		...(tenant === null ? [] : [on('tenant', `${table}_${child.base}_tenant_fk`, tenant)]),
	];
}
