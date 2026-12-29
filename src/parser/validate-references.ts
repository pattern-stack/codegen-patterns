/**
 * What a reference may hold, over the whole parsed set (KEY-1, `docs/specs/KEY-1.md`): is the row it names in this row's
 * tenant, and can the columns beside it be relied on. Each rule reads two entities, a reference against its target, so it runs
 * beside `validate-inheritance.ts` and `validate-parts.ts`. Which columns a key carries is `deriveEntityKeys`'s
 * (`src/derived/constraints/keys.ts`), the derivation the tables are rendered from: nothing here works it out again.
 *
 * Pure: it never throws and returns issues; the CLI surfaces them. A message names the entity and the relationship, says what
 * was found, and what to write instead.
 *
 * One mistake is one message. A link (`linkEdgesOf`) with no tenant onto a tenant's row is refused once, for all its ends, in
 * the words of what it gives away: which rows belong together. A part with no tenant whose owner has one is `validateParts`'s
 * to report (P5), and what it refers to is held as soon as that is mended.
 */

import type { AnalysisIssue, ParsedEntity, ParsedRelationship } from '../analyzer/types.js';
import { declaredColumnNullable, deriveEntityKeys, tenantColumnIn, type EntityKey, type KeyContext, type KeyDefinition } from '../derived/constraints/keys.js';
import { matchPairsOf } from '../schema/inheritance.js';
import { linkEdgesOf } from '../schema/links.js';
import { tenantSayersOf } from '../schema/parts.js';
import { holdsKey, ownsTarget } from '../schema/relationship-kinds.js';
import { tenantLine } from '../schema/tenancy.js';
import { placeInTenant, type ProjectTenant } from '../schema/tenant-entity.js';
import { keyDefinition, keySetOf } from './validate-inheritance.js';

export function validateReferences(entities: ParsedEntity[], options: ProjectTenant): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const byName = new Map(entities.map((e) => [e.name, e]));
	const byTable = new Map(entities.map((e) => [e.table, e]));
	const ctx = keySetOf(entities, options.tenancyColumn);
	const tenantOf = (e: ParsedEntity) => tenantColumnIn(keyDefinition(e), ctx);
	/** The entities that give `name` a tenant by saying `tenant_scoped`: itself, unless it is part of something or a kind of a base. */
	const sayersOf = (name: string): string =>
		quoted(
			tenantSayersOf(
				name,
				entities.map((e) => ({
					name: e.name,
					base: e.inherits?.base ?? null,
					owners: [...e.relationships.values()].filter((rel) => ownsTarget(rel)).map((rel) => rel.target),
				})),
				options.tenantEntity,
			),
		);
	/** What a link with no tenant gives away, and the line that ends it. */
	const linksATenants = (link: string, ends: ReadonlyArray<{ target: ParsedEntity }>, column: string): string =>
		`'${link}' links ${quoted(ends.map(({ target }) => target.name))}, whose rows are a tenant's, and its own rows are not: ` +
		`every tenant that can list it sees which rows belong together. Write ${tenantLine(column, options.tenancyColumn)} on ${sayersOf(link)}.`;
	const placeOf = (name: string) => placeInTenant(name, options.tenantEntity, ctx.definition);
	/** Why a row with no tenant can't name a tenant's: every tenant reads it, or, for a part of the tenant (TEN-2), nothing holds the two together. */
	const noTenantNames = (entity: string, target: string): string =>
		`'${entity}' is not tenant_scoped and '${target}' is, so ` +
		(placeOf(entity) === 'part' ? `nothing holds the ${target} it names to its own tenant` : `a row every tenant reads would name one tenant's ${target}`);
	/** The same for the tenant's own row, which has no tenant column to be held by and can't be given one (TEN-2). */
	const tenantNames = (entity: string, target: string, crossed: string): string =>
		`'${entity}' is the tenant itself, and no key can hold its row to its own '${target}' rows: ` +
		`say it on '${target}' instead (a field there, as 'is_main' would be), or write ${crossed}, and it can name any tenant's ${target}`;

	for (const entity of entities) {
		const def = keyDefinition(entity);
		const own = tenantOf(entity);
		const issue = (severity: 'error' | 'warning') => (field: string, message: string): void => {
			issues.push({ severity, type: 'reference_invalid', entity: entity.name, field, message, path: entity.sourcePath });
		};
		const error = issue('error');
		const warn = issue('warning');
		let keys: EntityKey[];
		try {
			keys = deriveEntityKeys(def, ctx);
		} catch {
			// Its tenant column can't be resolved: `validateTenancy` says why.
			continue;
		}
		// A shared row that names a tenant's, and doesn't say `cross_tenant`.
		const targets = [...entity.relationships.values()].flatMap((rel) => {
			const target = holdsKey(rel) ? byName.get(rel.target) : undefined;
			return target === undefined ? [] : [{ rel, target, theirs: tenantOf(target) }];
		});
		// A custom field's value is no row for every tenant: its definition, or what it is about, is one's. So the tenant is the one way out.
		const mayBeShared = !entity.eavValueTable;
		const sharing = own !== null ? [] : targets.filter(({ rel, theirs }) => theirs !== null && !rel.crossTenant && !ownsTarget(rel));
		if (sharing.length > 0 && !targets.some(({ rel, theirs }) => theirs !== null && ownsTarget(rel))) {
			const itself = placeOf(entity.name) === 'itself';
			const ends: readonly ParsedRelationship[] = linkEdgesOf(entity, options.tenancyColumn) ?? [];
			const scopedEnds = sharing.filter(({ rel }) => ends.includes(rel));
			if (itself) {
				for (const { rel, target } of sharing) {
					error(rel.name, `'${entity.name}' relationship '${rel.name}': ${tenantNames(entity.name, target.name, crossing(rel))}`);
				}
			} else if (scopedEnds.length > 0) {
				error(
					scopedEnds[0]!.rel.name,
					`${linksATenants(entity.name, scopedEnds, scopedEnds[0]!.theirs!)} ` +
						`If every tenant is meant to see that, write ${crossingAll(sharing.map(({ rel }) => rel))} instead.`,
				);
			} else {
				for (const { rel, target } of sharing) {
					error(
						rel.name,
						`'${entity.name}' relationship '${rel.name}': ${noTenantNames(entity.name, target.name)}: make ${sayersOf(entity.name)} tenant_scoped` +
							(mayBeShared ? `, or write ${crossing(rel)}` : ''),
					);
				}
			}
		}
		// The same link onto a part of the tenant itself that has no tenant column (TEN-2). A key has nothing to be held to there, so
		// nothing is refused: the link is only warned of.
		if (own === null && sharing.length === 0 && placeOf(entity.name) === null) {
			const ends: readonly ParsedRelationship[] = linkEdgesOf(entity, options.tenancyColumn) ?? [];
			const parts = targets.filter(({ rel, target, theirs }) => theirs === null && ends.includes(rel) && placeOf(target.name) === 'part');
			if (parts.length > 0) warn(parts[0]!.rel.name, linksATenants(entity.name, parts, options.tenancyColumn));
		}
		for (const key of keys) {
			const rel = entity.relationships.get(key.relationship)!;
			const target = byName.get(rel.target);
			if (!target) continue; // an unknown target is reported by reference resolution.
			// A target that holds a tenant without being tenant_scoped, as a membership does. `null` when this row has none itself,
			// and for the reference that is this row's tenant.
			const holds =
				own === null || rel.foreignKey === own || tenantOf(target) !== null
					? null
					: ([own, options.tenancyColumn].find((column) => hasColumn(target, column)) ?? null);
			for (const message of [
				...tenantProblems(entity, own, rel, target, tenantOf(target), holds, placeOf(target.name), key, def, ctx),
				...besideProblems(entity, rel, key, def, ctx),
			]) {
				error(rel.name, `'${entity.name}' relationship '${rel.name}': ${message}`);
			}
			// Nothing says which tenant's it is, unless the author does: `match:` holds it, `cross_tenant: true` lets it go.
			if (own === null || holds === null || rel.crossTenant || ownsTarget(rel)) continue;
			if (key.beside.some(([local]) => local === own)) continue;
			warn(
				rel.name,
				`'${entity.name}' relationship '${rel.name}': '${target.name}' is not tenant_scoped but has a '${holds}', and nothing holds it to this row's tenant, ` +
					`so it could name another tenant's ${target.name}. ${howToHold(entity, own, rel, target, holds, key, def, ctx)}, or write ${crossing(rel)} if it may`,
			);
		}

		// A foreign key a field declares holds one column, the id: nothing says whose row it is.
		const held = new Set(keys.map((k) => k.column));
		for (const [name, field] of entity.fields) {
			const target = field.foreignKey ? byTable.get(field.foreignKey.table) : undefined;
			if (!target || held.has(name) || tenantOf(target) === null) continue;
			const declare = `declare a belongs_to with 'target: ${target.name}, foreign_key: ${name}'`;
			error(
				name,
				placeOf(entity.name) === 'itself'
					? `'${entity.name}' field '${name}': ${tenantNames(entity.name, target.name, `${declare} and 'cross_tenant: true'`)}`
					: own === null
						? `'${entity.name}' field '${name}': ${noTenantNames(entity.name, target.name)}: make ${sayersOf(entity.name)} tenant_scoped and ${declare}` +
							(mayBeShared ? `, or ${declare} and 'cross_tenant: true'` : '')
						: `'${entity.name}' field '${name}': a field's foreign_key is not held to the tenant, so it could name another tenant's ${target.name}: ${declare}`,
			);
		}

		// The other side of a reference nobody declared: `has_many` over a plain uuid column has no key in the database.
		if (own === null) continue;
		for (const rel of entity.relationships.values()) {
			const target = byName.get(rel.target);
			const column = target?.fields.get(rel.foreignKey);
			// A field with a `foreign_key:` of its own is refused above, on the entity that declares it.
			if (holdsKey(rel) || rel.through !== undefined || !target || column === undefined || column.foreignKey !== undefined) continue;
			if ([...target.relationships.values()].some((r) => holdsKey(r) && r.foreignKey === rel.foreignKey)) continue;
			const plain = `'${entity.name}' relationship '${rel.name}': '${target.name}.${rel.foreignKey}' is a plain column`;
			const declare = `declare the belongs_to on '${target.name}', with 'target: ${entity.name}, foreign_key: ${rel.foreignKey}'`;
			error(
				rel.name,
				placeOf(target.name) === 'itself'
					? `${plain}, and ${tenantNames(target.name, entity.name, `${declare} and 'cross_tenant: true'`)}`
					: tenantOf(target) === null
						? `${plain}, and ${noTenantNames(target.name, entity.name)}: make ${sayersOf(target.name)} tenant_scoped and ${declare}` +
							(target.eavValueTable ? '' : `, or ${declare} and 'cross_tenant: true'`)
						: `${plain}, so nothing holds it to its tenant, or to an existing ${entity.name}: ${declare}`,
			);
		}
	}
	return issues;
}

/** Whether an entity declares a column by this name, as a field or as a reference's key. */
const hasColumn = (entity: ParsedEntity, column: string): boolean =>
	entity.fields.has(column) || [...entity.relationships.values()].some((r) => holdsKey(r) && r.foreignKey === column);

/** What lets a reference leave its row's tenant. The schema refuses it beside a cascade, so a cascade goes in the same edit. */
const crossing = (rel: ParsedRelationship): string => (rel.onDelete === 'cascade' ? "'cross_tenant: true' and 'on_delete: restrict'" : "'cross_tenant: true'");

/** The same, for every reference of one entity that needs it. */
function crossingAll(rels: readonly ParsedRelationship[]): string {
	const cascades = rels.filter((rel) => rel.onDelete === 'cascade');
	return (
		`'cross_tenant: true' on its relationship${rels.length === 1 ? '' : 's'} ${quoted(rels.map((rel) => rel.name))}` +
		(cascades.length === 0 ? '' : ` and 'on_delete: restrict' on ${quoted(cascades.map((rel) => rel.name))}`)
	);
}

/** `'a'`, `'a' and 'b'`, `'a', 'b' and 'c'`, each name once. */
const quoted = (names: readonly string[]): string => [...new Set(names)].map((n) => `'${n}'`).join(', ').replace(/, (?=[^,]*$)/, ' and ');

/** What an author writes to hold a reference to a target that has the tenant's column, `holds`, without being tenant_scoped. */
function howToHold(
	entity: ParsedEntity,
	own: string,
	rel: ParsedRelationship,
	target: ParsedEntity,
	holds: string,
	key: EntityKey,
	def: KeyDefinition,
	ctx: KeyContext,
): string {
	const field = target.fields.get(holds);
	if (field !== undefined && field.type !== 'uuid') {
		return `A tenant is a uuid and '${target.name}.${holds}' is type ${field.type}, so no key can hold the two together: make it 'type: uuid' and match it`;
	}
	// The whole `match:`, with what the reference matches already. A key names each column of its target once, so another column
	// on the target's tenant gives way to this one, and the message says so.
	const matched = matchPairsOf(rel);
	const replaced = matched.find(([, column]) => column === holds)?.[0];
	const pairs: Array<[string, string]> = [...matched.filter(([local]) => local !== replaced), [own, holds]];
	const line = pairs.every(([local, column]) => local === column)
		? `match: [${pairs.map(([local]) => local).join(', ')}]`
		: `match: { ${pairs.map(([local, column]) => `${local}: ${column}`).join(', ')} }`;
	// A key with a NULL in it is not checked. Where this row's tenant can be NULL, the reference must be too, and no delete may
	// empty one of the two and leave the other: neither this reference's `set_null` nor that of the tenant's own relationship.
	const tenantCanBeNull = declaredColumnNullable(def, own, ctx) === true;
	const nullable = tenantCanBeNull && !key.nullable;
	const carrier = [...entity.relationships.values()].find((r) => holdsKey(r) && r.foreignKey === own);
	const emptied = tenantCanBeNull ? [rel, carrier].filter((r) => r?.onDelete === 'set_null').map((r) => `'${r!.name}'`) : [];
	const also =
		(replaced !== undefined ? `, in place of '${replaced}', which is matched to '${target.name}.${holds}' now` : '') +
		(emptied.length > 0 ? `, with another on_delete than 'set_null' on ${emptied.join(' and ')}` : '') +
		(nullable || emptied.length > 0 ? ` (some rows of '${entity.name}' belong to no tenant)` : '');
	if (rel.role !== undefined) return `A role takes no 'match': declare it as a ${nullable ? 'nullable ' : ''}belongs_to with '${line}'${also}`;
	return `${nullable ? `Make '${rel.name}' nullable and write '${line}' on it` : `Write '${line}' on '${rel.name}'`}${also}`;
}

/** Whether the row a reference names is in this row's tenant. */
function tenantProblems(
	entity: ParsedEntity,
	own: string | null,
	rel: ParsedRelationship,
	target: ParsedEntity,
	theirs: string | null,
	/** The tenant's column on a target that is not tenant_scoped; `null` when it has none. */
	holds: string | null,
	/** Where the target stands in the tenant (`placeInTenant`). */
	targetPlace: ReturnType<typeof placeInTenant>,
	key: EntityKey,
	def: KeyDefinition,
	ctx: KeyContext,
): string[] {
	// REF-2: the tenant itself, or a part of it, is a tenant's row with no column to be held by. A key onto one that is not this
	// row's tenant is checked at the write to name this tenant's, so there it has a tenant to cross.
	const askedAtTheWrite = targetPlace !== null && rel.foreignKey !== own;
	if (rel.crossTenant && theirs === null && holds === null && !askedAtTheWrite) return [`'${target.name}' is not tenant_scoped, so there is no tenant to cross: remove 'cross_tenant'`];
	const matched = matchPairsOf(rel);
	if (rel.crossTenant && matched.some(([local]) => local === own)) {
		return [`'cross_tenant' lets it leave this row's tenant and 'match' on '${own}' holds it there: remove one of the two`];
	}
	const owns = ownsTarget(rel);
	// A shared row's reference into a tenant is the entity's own mistake, said once for all of them; a part's tenancy is its owner's (P5).
	// The reference that is this row's tenant names the tenant itself, which `validateTenancy` refuses as `tenant_scoped`.
	if (rel.crossTenant || theirs === null || own === null || rel.foreignKey === own) return [];
	if (matched.some(([local]) => local === own)) {
		return [`the key is already held to the tenant, because '${target.name}' is tenant_scoped too: remove '${own}' from 'match'`];
	}
	const onTheirs = matched.find(([, column]) => column === theirs);
	if (onTheirs !== undefined) {
		return [`the key already matches '${target.name}.${theirs}' to this row's '${own}', and names each column of its target once: remove '${onTheirs[0]}' from 'match'`];
	}
	if (!key.nullable && declaredColumnNullable(def, own, ctx)) {
		if (owns) return [`some rows of '${entity.name}' belong to no tenant (nullable: true), but a part lives in its owner's: remove 'nullable: true' from the tenant`];
		return [
			`some rows of '${entity.name}' belong to no tenant (nullable: true), and one of those could never have its '${rel.name}', which is required: ` +
				`remove 'nullable: true' from the tenant, make '${rel.name}' nullable, or write ${crossing(rel)}`,
		];
	}
	return [];
}

/** Whether the columns beside a reference can be relied on: Postgres doesn't check a key with a NULL in it. */
function besideProblems(entity: ParsedEntity, rel: ParsedRelationship, key: EntityKey, def: KeyDefinition, ctx: KeyContext): string[] {
	const out: string[] = [];
	const holderOf = (column: string) => [...entity.relationships.values()].find((r) => holdsKey(r) && r.foreignKey === column);
	const matched = matchPairsOf(rel);
	// The tenant beside a held reference is nobody's `match:`, and the relationship that carries it can empty it all the same.
	for (const [column] of key.beside) {
		const holder = matched.some(([local]) => local === column) ? undefined : holderOf(column);
		if (holder?.onDelete !== 'set_null') continue;
		out.push(
			`'${holder.name}' is on_delete: set_null, but it is this row's tenant and '${rel.name}' is held to it, so a ${holder.target} could never be deleted while a ${entity.name} names a '${rel.name}'. ` +
				`Write 'on_delete: cascade' on '${holder.name}' (the ${entity.name} goes with it) or 'restrict' (the delete is refused by name)`,
		);
	}
	for (const [column] of matched) {
		const holder = holderOf(column);
		if (holder?.onDelete === 'set_null') {
			out.push(
				`'${holder.name}' is on_delete: set_null, but '${rel.name}' matches on ${column}, so a ${holder.target} could never be deleted while a ${entity.name} holds one of its ` +
					`${rel.name}s. Write 'on_delete: cascade' on '${holder.name}' (the ${entity.name} goes with it) or 'restrict' (the delete is refused by name), or remove 'match' from '${rel.name}'`,
			);
		} else if (!key.nullable && declaredColumnNullable(def, column, ctx)) {
			out.push(`'${column}' can be NULL, and a key with a NULL in it is not checked, while '${rel.name}' is required: write 'required: true' on '${column}'`);
		}
	}
	if (out.length > 0 || key.clears === null || key.needs.length === 0) return out;
	const [column] = key.needs;
	const derived = declaredColumnNullable(def, column!, ctx) === null;
	return [
		derived
			? `on_delete: set_null over '${column}', which is derived from '${rel.target}' and is NULL whenever '${rel.name}' is: use 'restrict', 'no_action' or 'cascade' on '${rel.name}'`
			: `'${column}' can be NULL, and deleting the ${rel.target} could then leave '${rel.foreignKey}' pointing at nothing: ` +
				`make '${column}' required, or use 'restrict', 'no_action' or 'cascade' on '${rel.name}'`,
	];
}
