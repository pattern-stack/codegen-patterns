/**
 * Joined-table inheritance cross-validator (RFC-0006, #875)
 *
 * Runs over the whole parsed entity set because every rule here reads two
 * entities: a child against its base, a `match:` against its target, a
 * `choices_of:` against its owner. It reads `ParsedEntity`, not raw YAML: that
 * is the model S3's relation graph reads, and it already holds the columns a
 * `roles:` entry derives. The rules that read one file live in
 * `src/schema/inheritance.ts` (a Zod refinement).
 *
 *   R1  `choices_of:`'s target (no chains); a child's base declares a discriminator
 *   R2  each choice has at most one child; `as:` is one of the base's choices
 *   R3  one level: a base may not itself inherit
 *   R4  no name is declared on both a child and its base
 *   R6  a child declares a pattern only over its own columns
 *   R7  a child's `queries:` name only its own columns
 *   R8  base and children share one RESOLVED sync mode (not `load`: each feed is loaded its own way)
 *   R10 a `tenant_scoped` base declares its tenant column NOT NULL
 *   M1–M5  `match:`: the target columns, which local columns are held and which derived, and their types
 *
 * Pure and framework-agnostic, like `validate-emits.ts` and
 * `validate-semantic.ts`: it never throws and returns issues; the CLI surfaces
 * them. Every message names the entities (and fields) involved.
 */

import type { AnalysisIssue, ParsedEntity, ParsedRelationship } from '../analyzer/types.js';
import { getBehavior } from '../behaviors/index.js';
import { camelCase } from '../config/file-naming.js';
import { declaredPatternNames } from '../patterns/compose.js';
import { getPattern } from '../patterns/registry.js';
import { resolveImpliedBehaviors } from '../patterns/implied-behaviors.js';
import { foreignKeyColumnNullable } from '../schema/field-nullability.js';
import { keyPairsIn, keyRelationships, type KeyContext, type KeyDefinition } from '../derived/constraints/keys.js';
import { enumChoices, inheritsOf, matchPairsOf } from '../schema/inheritance.js';
import { VERSION_COLUMNS, versionTreesOf, versionTreeWith, type VersionTreeFacts } from '../schema/versions.js';
import { versionDefinitionOf } from './validate-versions.js';
import {
	baseTenantColumnIssue,
	memberTenantColumn,
	tenantColumnName,
	type TenancyEntityInput,
} from '../schema/tenancy.js';
import type { ProjectTenant } from '../schema/tenant-entity.js';
import { userColumnOf } from '../schema/user-column.js';
import { holdsKey, isVersionOf, onDeleteOf } from '../schema/relationship-kinds.js';
import { resolveSync } from '../derived/sync/mode.js';
import type { SyncMode } from '../schema/sync.js';
import { scopeFollowers } from './scope-steps.js';

export interface ValidateInheritanceOptions {
	/** The project's `tenancy.column`, resolved through `TenancyConfigSchema` by the caller (the one owner of the default). */
	tenancyColumn: string;
	/** What an entity with no `sync:` of its own resolves to in this project (`projectSyncMode`, `src/derived/sync/`). */
	syncMode: SyncMode;
}

/** The parsed model as the tenancy helpers read it. */
export function tenancyInput(e: ParsedEntity): TenancyEntityInput {
	return {
		entity: { pattern: e.pattern, patterns: e.patterns },
		behaviors: e.behaviors,
		tenant_scoped: e.tenantScoped,
		fields: Object.fromEntries(
			[...e.fields].map(([n, f]) => [
				n,
				{
					type: f.type,
					required: f.required,
					nullable: f.nullabilityUndeclared ? undefined : f.nullable,
					foreign_key: f.foreignKey && `${f.foreignKey.table}.${f.foreignKey.column}`,
				},
			]),
		),
		relationships: Object.fromEntries(
			[...e.relationships].map(([n, r]) => [n, { type: r.type, foreign_key: r.foreignKey, nullable: r.nullable }]),
		),
	};
}

/** The parsed model as the key derivation reads it. Its to-one roles are already relationships. */
export function keyDefinition(e: ParsedEntity): KeyDefinition {
	return {
		...tenancyInput(e),
		entity: { name: e.name, pattern: e.pattern, patterns: e.patterns },
		...(e.inherits ? { inherits: e.inherits } : {}),
		...(e.discriminator !== undefined ? { discriminator: e.discriminator } : {}),
		relationships: Object.fromEntries(
			[...e.relationships].map(([name, r]) => [
				name,
				{ type: r.type, target: r.target, foreign_key: r.foreignKey, nullable: r.nullable, on_delete: r.onDelete, match: r.match, cross_tenant: r.crossTenant },
			]),
		),
	};
}

/** The whole parsed set as the key derivation reads it. */
export function keySetOf(entities: readonly ParsedEntity[], tenancyColumn: string): KeyContext {
	const definitions = new Map(entities.map((e) => [e.name, keyDefinition(e)]));
	return { definition: (name) => definitions.get(name), tenancyColumn };
}

/** The names a table declares on its own: fields, FK columns, relation and role keys, and the columns a `match:` derives. */
function ownNames(e: ParsedEntity): Map<string, string> {
	const names = new Map<string, string>();
	const add = (n: string, what: string) => {
		if (!names.has(n)) names.set(n, what);
	};
	for (const f of e.fields.keys()) add(f, `field '${f}'`);
	for (const [key, rel] of e.relationships) {
		add(key, rel.role !== undefined ? `role '${key}'` : `relationship '${key}'`);
		if (holdsKey(rel)) {
			add(
				rel.foreignKey,
				rel.role !== undefined
					? `foreign key '${rel.foreignKey}' (role '${key}')`
					: `foreign key '${rel.foreignKey}' (relationship '${key}')`,
			);
		}
	}
	for (const key of e.roles?.keys() ?? []) add(key, `role '${key}'`);
	// A `match:` derives its local column when the entity does not declare it (RFC-0006 §2.4).
	for (const [key, rel] of e.relationships) {
		for (const [local] of matchPairsOf(rel)) {
			if (!e.fields.has(local)) add(local, `column '${local}' derived by the match: of relationship '${key}'`);
		}
	}
	return names;
}

/** The columns a behavior, the tenant block or (for a child) the family adds to a table, besides its declared fields. */
function implicitColumns(
	e: ParsedEntity,
	tenancyColumn: string,
	base?: ParsedEntity,
): Map<string, string> {
	const cols = new Map<string, string>([['id', "the primary key 'id'"]]);
	const implied = resolveImpliedBehaviors({ pattern: e.pattern, patterns: e.patterns });
	for (const name of new Set([...e.behaviors, ...implied])) {
		for (const f of getBehavior(name)?.fields ?? []) cols.set(f.name, `the '${f.name}' column of the '${name}' behavior`);
	}
	for (const patternName of declaredPatternNames(e)) {
		for (const c of getPattern(patternName)?.columns ?? []) {
			cols.set(c.name, `the '${c.name}' column of the '${patternName}' pattern`);
		}
	}
	if ([...e.relationships.values()].some((r) => isVersionOf(r))) {
		for (const c of VERSION_COLUMNS) cols.set(c.name, `the '${c.name}' column that version_of brings`);
	}
	const tenant = tenantColumnName(e.tenantScoped, tenancyColumn);
	if (tenant !== null) cols.set(tenant, `the tenant column '${tenant}'`);
	if (base !== undefined) {
		// A child carries its base's kind and tenant column (RFC-0006 §2.1), pinned by the composite FKs.
		if (base.discriminator !== undefined) {
			cols.set(base.discriminator, `the '${base.discriminator}' column the child carries from its base '${base.name}'`);
		}
		const baseTenant = tenantColumnName(base.tenantScoped, tenancyColumn);
		if (baseTenant !== null) cols.set(baseTenant, `the tenant column '${baseTenant}' the child carries from its base '${base.name}'`);
	}
	return cols;
}

/**
 * The literal choice list of an enum field, following ONE `choices_of:` hop; `undefined` when unknown. The parsed
 * model spells the key `choicesOf` and holds fields in a `Map`, so this only adapts the shape — the resolution is
 * `enumChoices`, the one the derivation and the templates read too.
 */
function resolveChoices(
	byName: Map<string, ParsedEntity>,
	e: ParsedEntity,
	field: string,
): string[] | undefined {
	const f = e.fields.get(field);
	if (f === undefined) return undefined;
	return enumChoices(
		{ choices: f.choices, choices_of: f.choicesOf },
		(name) => {
			const owner = byName.get(name);
			if (owner === undefined) return undefined;
			return { fields: Object.fromEntries([...owner.fields].map(([k, v]) => [k, { choices: v.choices }])) };
		},
	);
}

/**
 * The SQL type identity of a column for M2 / M3 / M5: two columns are
 * comparable when this string is equal. An enum's identity is whose list of
 * choices it holds — the field's own, or the `choices_of:` owner's.
 */
function sqlTypeKey(e: ParsedEntity, column: string): string | undefined {
	const f = e.fields.get(column);
	// A key's column with no field of its own is a uuid, and so is the user column that `user_tracking` adds (USER-1).
	if (f === undefined) return declaresColumn(e, column) === undefined ? undefined : 'uuid';
	if (f.type === 'enum') return f.choicesOf !== undefined ? `enum:${f.choicesOf}` : `enum:${e.name}.${column}`;
	return f.type;
}

/** A type as an author reads it: `enum:doc.kind` is the enum of `doc.kind`. */
function sayType(type: string | undefined): string {
	if (type === undefined) return 'unknown';
	return type.startsWith('enum:') ? `the enum of '${type.slice('enum:'.length)}'` : `type ${type}`;
}

/** Whether a declared column is NOT NULL; `undefined` when the entity does not declare it. */
function columnNotNull(e: ParsedEntity, column: string): boolean | undefined {
	for (const rel of e.relationships.values()) {
		if (holdsKey(rel) && rel.foreignKey === column) {
			// `ParsedField.nullable` already folds the FK rule in for a declared FK field.
			const field = e.fields.get(column);
			return !foreignKeyColumnNullable(rel.nullable, field ? { nullable: field.nullable } : undefined);
		}
	}
	const f = e.fields.get(column);
	return f === undefined ? undefined : !f.nullable;
}

/** Whether the entity has the column of its own: a field, the user column `user_tracking` adds as one, or an FK column. */
function declaresColumn(e: ParsedEntity, column: string): 'field' | 'foreign key column' | undefined {
	if (e.fields.has(column) || userColumnOf(tenancyInput(e))?.column === column) return 'field';
	for (const rel of e.relationships.values()) {
		if (holdsKey(rel) && rel.foreignKey === column) return 'foreign key column';
	}
	return undefined;
}

/** Cross-validate the whole entity set. Never throws. */
export function validateInheritance(
	entities: ParsedEntity[],
	options: ValidateInheritanceOptions,
): AnalysisIssue[] {
	const { tenancyColumn, syncMode } = options;
	const issues: AnalysisIssue[] = [];
	const byName = new Map<string, ParsedEntity>();
	for (const e of entities) byName.set(e.name, e);

	const error = (entity: ParsedEntity, type: string, message: string, field?: string): void => {
		issues.push({
			severity: 'error',
			type,
			entity: entity.name,
			...(field !== undefined ? { field } : {}),
			message,
			path: entity.sourcePath,
		});
	};

	// ---- choices_of: names an existing entity's enum field with literal choices.
	for (const e of entities) {
		for (const [fieldName, field] of e.fields) {
			if (field.choicesOf === undefined) continue;
			const [ownerName, ownerField] = field.choicesOf.split('.') as [string, string];
			const where = `'${e.name}.${fieldName}': choices_of '${field.choicesOf}'`;
			const owner = byName.get(ownerName);
			if (ownerName === e.name) {
				error(e, 'choices_of_invalid', `R1 — ${where} names the entity's own field. Share an enum with ANOTHER entity, or declare literal 'choices:' here.`, fieldName);
			} else if (owner === undefined) {
				error(e, 'choices_of_invalid', `R1 — ${where}: there is no entity '${ownerName}'.`, fieldName);
			} else {
				const target = owner.fields.get(ownerField);
				if (target === undefined) {
					error(e, 'choices_of_invalid', `R1 — ${where}: '${ownerName}' declares no field '${ownerField}'.`, fieldName);
				} else if (target.type !== 'enum') {
					error(e, 'choices_of_invalid', `R1 — ${where}: '${ownerName}.${ownerField}' is 'type: ${target.type}', not an enum.`, fieldName);
				} else if (target.choicesOf !== undefined || target.choicesFrom !== undefined || !target.choices?.length) {
					error(
						e,
						'choices_of_invalid',
						`R1 — ${where}: '${ownerName}.${ownerField}' must declare literal 'choices:'. ` +
							`'choices_of' does not chain through another 'choices_of' or 'choices_from'.`,
						fieldName,
					);
				}
			}
		}
	}

	// ---- A default of an enum column is one of its choices (ENUM-1): the column is text, so only a CHECK refuses it,
	// at the first insert that leaves the value out.
	for (const e of entities) {
		for (const [fieldName, field] of e.fields) {
			const choices = resolveChoices(byName, e, fieldName);
			if (choices === undefined || field.default === undefined || field.default === null) continue;
			// An array column's default that is not a list is a literal for the database to read.
			if (field.type === 'string_array' && !Array.isArray(field.default)) continue;
			for (const value of Array.isArray(field.default) ? field.default : [field.default]) {
				if (choices.includes(value as string)) continue;
				error(e, 'default_not_a_choice', `'${e.name}.${fieldName}' default: '${String(value)}' is not a choice of '${fieldName}'. Its choices are ${choices.join(', ')}.`, fieldName);
			}
		}
	}

	// ---- Families.
	const childrenOf = new Map<string, ParsedEntity[]>();
	for (const e of entities) {
		const child = e.inherits;
		if (child === undefined) continue;
		const name = e.name;
		const base = byName.get(child.base);

		if (child.base === name) {
			error(e, 'inherits_invalid', `R3 — '${name}' inherits itself.`);
			continue;
		}
		if (base === undefined) {
			error(e, 'inherits_invalid', `R3 — '${name}' inherits '${child.base}', but there is no entity '${child.base}'.`);
			continue;
		}
		const list = childrenOf.get(child.base) ?? [];
		list.push(e);
		childrenOf.set(child.base, list);

		// R3: one level.
		if (base.inherits !== undefined) {
			error(
				e,
				'inherits_invalid',
				`R3 — '${name}' inherits '${child.base}', which itself inherits '${base.inherits.base}'. ` +
					`Inheritance is one level: a base cannot be a child.`,
			);
			continue;
		}

		// R1: the base names the discriminator the child's kind is checked against.
		if (base.discriminator === undefined) {
			error(
				e,
				'inherits_invalid',
				`R1 — '${name}' inherits '${child.base}', which declares no 'discriminator:'. ` +
					`Name the base's kind enum field there.`,
			);
			continue;
		}
		const choices = resolveChoices(byName, base, base.discriminator);
		if (choices !== undefined && !choices.includes(child.as)) {
			error(
				e,
				'inherits_invalid',
				`R2 — '${name}' is the '${child.as}' kind of '${child.base}', but '${child.base}.${base.discriminator}' ` +
					`has no choice '${child.as}' (choices: ${choices.join(', ')}). ` +
					`Add it to the base, name the kind with 'inherits: { base: ${child.base}, as: <choice> }', or write ` +
					`'children_add_choices: true' on '${child.base}.${base.discriminator}' to let its children bring their kinds.`,
			);
		}

		// R4: nothing is declared on both tables.
		const baseOwn = ownNames(base);
		const baseImplicit = implicitColumns(base, tenancyColumn);
		const childOwn = ownNames(e);
		for (const [n, what] of childOwn) {
			// By the key, which the flat row has one of: `updatedAt` here is `updated_at` there.
			const twin = [...baseOwn, ...baseImplicit].find(([name]) => camelCase(name) === camelCase(n));
			const baseHas = baseOwn.get(n) ?? baseImplicit.get(n) ?? twin?.[1];
			// A `match:` on the base's column. On its tenant column, the child has a copy, and the key uses it.
			const matching = [...e.relationships.values()].find((r) => holdsKey(r) && r.foreignKey !== n && matchPairsOf(r).some(([local]) => local === n));
			if (matching && !e.fields.has(n) && baseHas !== undefined) {
				if (n === tenantColumnName(base.tenantScoped, tenancyColumn)) continue;
				error(
					e,
					'match_invalid',
					`'${name}' relationship '${matching.name}': match on a base's column is not built: '${n}' is on the base '${child.base}', and the key would need it on '${name}' too. ` +
						`Put the relationship on '${child.base}', or check it where the row is written.`,
					matching.name,
				);
				continue;
			}
			if (baseHas !== undefined) {
				error(
					e,
					'inherits_name_collision',
					`R4 — '${name}' declares ${what}, and its base '${child.base}' declares ${baseHas}. ` +
						`DTOs and flat rows merge the two, so a name belongs to one table: rename it on '${name}' or drop it.`,
					n,
				);
			}
		}
		// The two derived relation keys: the child's edge to its base, the base's edge to the child.
		const childEdge = childOwn.get(child.base) ?? implicitColumns(e, tenancyColumn).get(child.base);
		if (childEdge !== undefined) {
			error(
				e,
				'inherits_name_collision',
				`R4 — '${name}' declares ${childEdge}, which is the name of the relation to its base '${child.base}' ` +
					`(the generator adds it). Rename it.`,
				child.base,
			);
		}
		const baseEdge = baseOwn.get(name) ?? baseImplicit.get(name);
		if (baseEdge !== undefined) {
			error(
				base,
				'inherits_name_collision',
				`R4 — '${child.base}' declares ${baseEdge}, which is the name of the relation to its child '${name}' ` +
					`(the generator adds it). Rename it.`,
				name,
			);
		}

		// R6: a child declares a pattern only over the columns it owns.
		const baseColumns = new Set<string>([...baseOwn.keys(), ...baseImplicit.keys()]);
		const baseOnly = (col: string) => baseColumns.has(col) && !childOwn.has(col);
		for (const patternName of declaredPatternNames(e)) {
			const definition = getPattern(patternName);
			// Parsed through the pattern's own schema, as composition does: a config that fails it is
			// reported there, and reads as no config here.
			const parsed = definition?.configSchema?.safeParse(e.patternConfig?.[patternName] ?? {});
			if (definition === undefined || patternName === 'Base') continue;
			// Fails closed: a pattern that does not say which columns it reads cannot be shown to read only the
			// child's own, so declaring it on a child is an error naming the pattern (D1).
			if (definition.columnsRead === undefined) {
				error(
					e,
					'inherits_pattern_config',
					`R6 — '${name}' declares pattern '${patternName}', which does not state the columns it reads ` +
						`(no 'columnsRead'), so it cannot be checked against its base '${child.base}'. ` +
						`Declare it on '${child.base}', or give the pattern a 'columnsRead'.`,
				);
				continue;
			}
			const read = definition.columnsRead(parsed?.success ? parsed.data : undefined);
			for (const col of read) {
				if (baseOnly(col)) {
					error(
						e,
						'inherits_pattern_config',
						`R6 — '${name}' declares pattern '${patternName}', which reads the column '${col}', and its base ` +
							`'${child.base}' owns that column. A pattern is declared on the table that owns its columns: ` +
							`declare it on '${child.base}', or point its config at a column of '${name}'.`,
						col,
					);
				}
			}
		}

		// R7: a child's queries name only its own columns — by-column and search queries alike.
		const queryColumns: string[] = [
			...(e.queries ?? []).flatMap((q) => {
				const order = q.order?.trim().split(/\s+/)[0];
				return [...q.by, ...(q.select ?? []), ...(order ? [order] : [])];
			}),
			...(e.searchQueries ?? []).flatMap((q) => [...q.filters, ...(q.search !== undefined ? [q.search] : [])]),
		];
		for (const col of queryColumns) {
			if (baseOnly(col)) {
				error(
					e,
					'inherits_query',
					`R7 — a query on '${name}' names '${col}', a column of its base '${child.base}'. ` +
						`A finder or filter by a base column is a read on the base: declare it on '${child.base}'.`,
					col,
				);
			}
		}

		// R8: one RESOLVED sync mode per family (an undeclared mode is the project's). `load` may differ: it says how much
		// of a feed the browser holds, not whether there is one to join.
		const childMode = resolveSync(e.sync, syncMode).mode;
		const baseMode = resolveSync(base.sync, syncMode).mode;
		if (childMode !== baseMode) {
			error(
				e,
				'inherits_sync',
				`R8 — '${name}' syncs '${childMode}' and its base '${child.base}' syncs '${baseMode}'` +
					` (in this project an entity with no 'sync:' syncs '${syncMode}'). ` +
					`A family shares one sync mode: declare the same 'sync:' on both.`,
			);
		}
	}

	// R2 (each kind has at most one child), and R10 on each base.
	for (const [baseName, children] of childrenOf) {
		const byKind = new Map<string, string[]>();
		for (const c of children) byKind.set(c.inherits!.as, [...(byKind.get(c.inherits!.as) ?? []), c.name]);
		for (const [kind, names] of byKind) {
			if (names.length > 1) {
				error(
					children.find((c) => c.name === names[1])!,
					'inherits_invalid',
					`R2 — '${names.join("' and '")}' are both the '${kind}' kind of '${baseName}'. ` +
						`Each choice has at most one child; give one of them a different 'as:' (and a matching choice).`,
				);
			}
		}
	}
	// A default on the kind column that names a kind with a table: a create or an upsert that names no kind passes "a kind
	// with a child is written through the child", and the database then fills in that kind, with no row of the child's.
	for (const e of entities) {
		const kind = e.discriminator === undefined ? undefined : e.fields.get(e.discriminator)?.default;
		const child = (childrenOf.get(e.name) ?? []).find((c) => c.inherits!.as === kind);
		if (child === undefined) continue;
		error(
			e,
			'inherits_invalid',
			`${e.name}: ${e.discriminator} has the default '${String(kind)}', a kind with a table of its own (${child.name}). ` +
				'Leave the default out, or name a kind that has none.',
			e.discriminator,
		);
	}
	for (const e of entities) {
		if (e.discriminator === undefined) continue;
		try {
			const issue = baseTenantColumnIssue(e.name, tenancyInput(e), tenancyColumn);
			if (issue !== null) error(e, 'inherits_tenancy', issue);
		} catch {
			// The tenancy resolver's own refusal (a colliding column, a field that isn't a uuid): `validateTenancy` reports it.
		}
	}

	// ---- match: the columns beside a reference (RFC-0006 §2.4, KEY-1), on every key-holding relationship in the set.
	// A local column the entity has is HELD to the target's: the caller writes it and the database compares. One it doesn't
	// have is DERIVED from the target's, and filled on every write. What a NULL in either means is `validateReferences`'s.
	for (const e of entities) {
		const name = e.name;
		const base = e.inherits !== undefined ? byName.get(e.inherits.base) : undefined;
		const implicit = implicitColumns(e, tenancyColumn, base);
		const tenant = tenantColumnName(e.tenantScoped, tenancyColumn) ?? (base ? tenantColumnName(base.tenantScoped, tenancyColumn) : null);
		// derived column -> the first relationship that matched it (M3).
		const claimed = new Map<string, { rel: string; target: string; col: string; type: string | undefined }>();

		for (const [relName, rel] of e.relationships) {
			if (rel.match === undefined || !holdsKey(rel)) continue; // the single-file half is the schema's.
			const target = byName.get(rel.target);
			if (target === undefined) continue; // an unknown target is reported by reference resolution.
			const where = `'${name}' relationship '${relName}': match`;

			const matchedTo = new Map<string, string>();
			for (const [local, targetCol] of matchPairsOf(rel)) {
				const theirs = `'${rel.target}.${targetCol}'`;
				if (local === rel.foreignKey) {
					error(e, 'match_invalid', `${where}: '${local}' is the reference itself, which already names the ${rel.target} by its id: remove it from 'match'.`, relName);
					continue;
				}
				// A foreign key names each column of its target once.
				const twice = matchedTo.get(targetCol);
				if (twice !== undefined) {
					error(e, 'match_invalid', `${where}: '${twice}' and '${local}' are both matched to ${theirs}. A key names each column of its target once: remove one of them.`, relName);
					continue;
				}
				matchedTo.set(targetCol, local);
				const type = sqlTypeKey(target, targetCol) ?? (targetCol === tenantColumnName(target.tenantScoped, tenancyColumn) ? 'uuid' : undefined);
				if (type === undefined) {
					error(e, 'match_invalid', `${where}: '${rel.target}' has no column '${targetCol}'. The right side of a match is a field or a foreign key of '${rel.target}'.`, relName);
					continue;
				}

				// Held: a field, another relationship's key, or the tenant column. Nothing fills it.
				if (declaresColumn(e, local) !== undefined || local === tenant) {
					const ours = sqlTypeKey(e, local) ?? 'uuid';
					if (ours === type) continue;
					const enumOf = type.startsWith('enum:') ? type.slice('enum:'.length) : null;
					error(
						e,
						'match_invalid',
						`${where}: '${name}.${local}' is ${sayType(ours)} and ${theirs} is ${sayType(type)}. The two columns of a key have one type` +
							(enumOf !== null && ours.startsWith('enum:') ? `: declare '${local}' as 'choices_of: ${enumOf}'.` : '.'),
						relName,
					);
					continue;
				}
				const taken = implicit.get(local);
				if (taken !== undefined) {
					if (local === base?.discriminator) continue; // on the base: refused above, with its other columns.
					error(e, 'match_invalid', `${where}: '${local}' is ${taken}, which nobody writes to match a ${rel.target}. Match on a field or a foreign key of '${name}'.`, relName);
					continue;
				}

				// Derived. A copy of a column that can be NULL could be NULL while the reference is set. The tenant column that
				// `tenant_scoped` makes is nobody's declaration: whether it can be NULL is the target's `tenant_scoped` to say.
				const undeclared = declaresColumn(target, targetCol) === undefined;
				const canBeNull = undeclared ? typeof target.tenantScoped === 'object' && target.tenantScoped?.nullable === true : columnNotNull(target, targetCol) === false;
				if (canBeNull) {
					error(
						e,
						'match_invalid',
						`${where}: '${name}' has no column '${local}', so it would be derived from ${theirs}, which can be NULL, and a key with a NULL in it is not checked. ` +
							`Declare '${local}' under fields: and send it with the row.`,
						relName,
					);
					continue;
				}
				// Without `cross_tenant` the key holds that column already, and `validateReferences` says so.
				if (undeclared && rel.crossTenant) {
					error(
						e,
						'match_invalid',
						`${where}: '${local}' would be derived from ${theirs}, the tenant column that tenant_scoped makes, which '${rel.target}' doesn't declare. ` +
							`Declare it under fields: of '${rel.target}': '${targetCol}: { type: uuid, required: true }'.`,
						relName,
					);
					continue;
				}
				// One derived column may be matched by two relationships only if the target columns share a SQL type.
				const prior = claimed.get(local);
				if (prior === undefined) {
					claimed.set(local, { rel: relName, target: rel.target, col: targetCol, type });
				} else if (prior.type !== type) {
					const bothEnum = prior.type?.startsWith('enum:') && type.startsWith('enum:');
					error(
						e,
						'match_invalid',
						`${where}: '${local}' would be derived from two columns of different types, '${prior.target}.${prior.col}' (relationship '${prior.rel}', ${sayType(prior.type)}) ` +
							`and ${theirs} (${sayType(type)}).` +
							(bothEnum ? ` Both columns must take the same list: declare one of them as 'choices_of:' the other.` : ` Give them different local columns.`),
						relName,
					);
				}
			}
		}
	}

	return issues;
}

/**
 * The entities a rendered one's generated files read, and so must be rendered with it: a child's BASE (its file imports
 * the base's table, so the base must exist and validate); every entity a composite key of it points at
 * (that table carries the `unique(id, …)` the key needs) — a `match:`, a reference held to the
 * tenant (KEY-1); and the target of every key that cascades, a part's owner first of all, whose repository's `delete` walks
 * what hangs under it (FAM-1). Names only; ones already in `rendered`, and the entity itself, are left out.
 *
 * Rendering a child re-renders its base, so a stale base becomes current and a rejected base rejects the child.
 *
 * SHAPES-1: an entity's REFERRERS too (every entity with a `belongs_to` / `part_of` / to-one role onto it). A
 * referrer's shapes print what they read of it: whether its HTTP default keeps the hop (`api:`) and whether the
 * reference can read back null (its scope: soft delete, user tracking, tenancy). So rendering an entity alone re-renders
 * them, and flipping it to `api: false` cannot leave a referrer exposing it. Its tenancy decides their keys, too.
 *
 * REF-2: a referrer is also an entity with a field whose `foreign_key:` names the table of this one, or of one that follows its
 * scope. Which of its writes are checked is printed in it, so making this one private must not leave it without the list.
 *
 * FAM-2: and what reads its SCOPE, however far down (`scopeFollowers`), with the referrers of each: `soft_delete` on an
 * owner changes the repository of a part of its part, of a base's children, and of the base of a part that is a child.
 *
 * VERSION-1: everything under an entity that is, or is under, a version. Whether a repository refuses a write to a
 * frozen version is printed in it, and follows from the YAML of the entities above it: making an entity a version must
 * not leave the repository of a part three levels down without the guard.
 *
 * FIELDS-1: the entities with custom fields, the definitions, the option and what a custom field may point at, all
 * together: each prints keys, uniques or checks read from the others.
 *
 * ENUM-1: the entities that borrow its list of choices (`choices_of:`), whose checks print that list, and those that
 * borrow its base's: a new kind is added to the base's list by rendering the child.
 *
 * TEN-2: with an entity that has a say in who the tenant is (`tenant_scoped`, or a key over a tenant column), the tenant's own.
 * One new line in `task.yaml` can make `household` the tenant, and a render of `task` alone must not leave it open. So also what
 * reads its scope, and the referrers whose hop can now be null: not those over their own tenant column, which can't.
 */
export function inheritanceCounterparts(entities: ParsedEntity[], rendered: ReadonlySet<string>, tenancy: ProjectTenant): string[] {
	const byName = new Map(entities.map((e) => [e.name, e]));
	const context = keySetOf(entities, tenancy.tenancyColumn);
	const followersOf = scopeFollowers(entities);
	const tenantColumnOf = (e: ParsedEntity) => memberTenantColumn(e.tenantScoped, byName.get(e.inherits?.base ?? '')?.tenantScoped, tenancy.tenancyColumn);
	const tenantColumns = new Set(entities.map(tenantColumnOf));
	const saysWhoTheTenantIs = (e: ParsedEntity): boolean =>
		tenantColumnOf(e) !== null ||
		[...e.relationships.values()].some((r) => holdsKey(r) && tenantColumns.has(r.foreignKey)) ||
		[...e.fields.values()].some((f) => f.foreignKey !== undefined && tenantColumns.has(f.name));
	/** Every key an entity holds: the columns it is in, and the entity it names. */
	const nameOfTable = new Map(entities.map((e) => [e.table, e.name]));
	const keysOf = (e: ParsedEntity): Array<{ column: string; target: string }> => [
		...[...e.relationships.values()].filter((r) => holdsKey(r)).map((r) => ({ column: r.foreignKey, target: r.target })),
		...[...e.fields.values()].flatMap((f) => {
			const target = f.foreignKey === undefined ? undefined : nameOfTable.get(f.foreignKey.table);
			return target === undefined ? [] : [{ column: f.name, target }];
		}),
	];
	// A person's scope names the column their membership says the tenant by, which is a key onto the tenant's own (PEOPLE-1).
	const people = entities.filter((e) => e.seenThrough !== undefined && byName.get(e.seenThrough)?.tenantScoped !== true).map((e) => e.name);
	const readsTheTenant = tenancy.tenantEntity === null ? [] : [tenancy.tenantEntity, ...people].flatMap((name) => [name, ...followersOf(name)]);
	const withTheTenant = [
		...readsTheTenant,
		...entities
			.filter((e) => keysOf(e).some((key) => readsTheTenant.includes(key.target) && key.column !== tenantColumnOf(e)))
			.map((e) => e.name),
	];
	const trees = versionTreesOf(entities.map(versionDefinitionOf));
	const customFields = new Set(
		entities.flatMap((e) => [
			...(e.customFields ? [e.name, ...e.customFields.references] : []),
			...(e.definesCustomFields ? [e.name, e.definesCustomFields.options] : []),
		]),
	);
	const out: string[] = [];
	for (const name of rendered) {
		const def = context.definition(name);
		if (!def) continue;
		const base = inheritsOf(def as never)?.base;
		const keyed = keyRelationships(def)
			.filter(([, rel]) => onDeleteOf(rel) === 'cascade' || keyPairsIn(def, rel, context).length > 0)
			.map(([, rel]) => rel.target);
		const tree = versionTreeWith(name, trees);
		const below = tree === null ? [] : tree.parts.map((p) => p.entity).filter((part) => isBelow(tree, part, name));
		const followers = followersOf(name);
		const followed = new Set([name, ...followers]);
		const referrers = entities
			.filter((other) => keysOf(other).some((key) => followed.has(key.target)))
			.map((other) => other.name);
		const together = customFields.has(name) ? customFields : [];
		const lists = new Set(base === undefined ? [name] : [name, base]);
		const borrowers = entities
			.filter((other) => [...other.fields.values()].some((f) => f.choicesOf !== undefined && lists.has(f.choicesOf.split('.')[0]!)))
			.map((other) => other.name);
		const theTenants = saysWhoTheTenantIs(byName.get(name)!) ? withTheTenant : [];
		for (const c of [...(base === undefined ? [] : [base]), ...keyed, ...followers, ...referrers, ...below, ...together, ...borrowers, ...theTenants]) {
			if (c === name || rendered.has(c) || out.includes(c) || !context.definition(c)) continue;
			out.push(c);
		}
	}
	return out;
}

/** Whether `part` is somewhere under `name` in a version's tree. */
function isBelow(tree: VersionTreeFacts, part: string, name: string): boolean {
	const above = tree.parts.find((p) => p.entity === part)?.of;
	return above !== undefined && (above === name || isBelow(tree, above, name));
}
