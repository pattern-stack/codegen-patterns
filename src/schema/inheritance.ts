/**
 * Joined-table inheritance — the single-file half of RFC-0006's rules (#875).
 *
 * Everything here reads ONE entity's YAML; the rules that read two files (the
 * base's choices, a child's collisions with its base, `match:` targets) are in
 * `src/parser/validate-inheritance.ts`, which reads the parsed model. The two
 * halves share `inheritsOf` ("which entity is a child, which a base, what is its
 * kind value"); each keeps its own column lookup because it reads a different
 * model (raw YAML here, `ParsedEntity` there).
 *
 * Rule numbers are the RFC's (§1.2 R1–R11, §2.4 M1–M5, §8 refusals).
 */

import { camelCase } from '../config/file-naming.js';
import { declaredPatternNames } from '../patterns/compose.js';
import type { EntityDefinition } from './entity-definition.schema.js';
import { fieldColumnNullable, foreignKeyColumnNullable } from './field-nullability.js';
import { BASE_ONLY_BEHAVIORS, isTenantScoped, lifecycleBehaviorsDeclared } from './tenancy.js';
import { userColumnOf } from './user-column.js';
import { holdsKey, type RelationshipOnDelete } from './relationship-kinds.js';

export interface InheritsDeclaration {
	base: string;
	/** The kind value: the long form's `as:`, else the entity's own name. */
	as: string;
}

/** The YAML path of a child's `inherits:` — the path every origin and relation id of it is spelled from. */
export const INHERITS_PATH = ['inherits'] as const;

/**
 * The id of the `inherits` relation of a child — `<child>.inherits`, spelled as REL-1 spells an origin
 * (`[doc.name, ...path].join('.')`) over {@link INHERITS_PATH}. The ONE spelling: the derivation lists the relation under
 * it, REL-1's edge uses it as its origin, and the serialized graph hands it to Studio.
 */
export function inheritsRelationId(child: string): string {
	return [child, ...INHERITS_PATH].join('.');
}

/** The parsed `inherits:` of an entity — `null` for a base or a plain entity. */
export function inheritsOf(
	def: Pick<EntityDefinition, 'inherits'> & { entity: { name: string } },
): InheritsDeclaration | null {
	const raw = def.inherits;
	if (raw === undefined) return null;
	if (typeof raw === 'string') return { base: raw, as: def.entity.name };
	return { base: raw.base, as: raw.as ?? def.entity.name };
}

/**
 * The relation key of a family edge (RFC-0006 §3.1): the entity name camelCased (`call_2` → `call_2`). The ONE owner —
 * the manifest (`build-graph.ts`) names the edge with it and the generated repositories print the same key into
 * `with:`, so the two cannot disagree.
 */
export function familyRelationKey(entityName: string): string {
	return camelCase(entityName);
}

/** One child of a base, across an entity set: its name and the kind value it is `as`. */
export interface InheritanceChild {
	name: string;
	as: string;
}

/**
 * The children of `baseName` across a whole entity set — every entity whose `inherits:` names it, sorted by kind
 * value. The ONE answer to "does this base have child tables, and which": the generated family reads, the derived
 * API surface and the includes gate all read it (RFC-0006 §3.3, ADR-046).
 */
export function inheritanceChildrenOf(
	baseName: string,
	definitions: Iterable<Pick<EntityDefinition, 'inherits'> & { entity: { name: string } }>,
): InheritanceChild[] {
	const out: InheritanceChild[] = [];
	for (const def of definitions) {
		const d = inheritsOf(def);
		if (d !== null && d.base === baseName) out.push({ name: def.entity.name, as: d.as });
	}
	return out.sort((a, b) => (a.as < b.as ? -1 : a.as > b.as ? 1 : 0));
}

/**
 * The index, in `unique_indexes`, of the entry marked `natural_key: true` (R11: at most one) — `-1` when none.
 * The ONE reader of the marker: the generated `upsertByNaturalKey`'s conflict target and the derived API surface's
 * "does this entity upsert, and caused by which declaration" both read it (RFC-0006 §4.2, ADR-046).
 */
export function naturalKeyIndexOf(def: { unique_indexes?: readonly { natural_key?: boolean }[] | null }): number {
	return (def.unique_indexes ?? []).findIndex((entry) => entry.natural_key === true);
}

/** The base a child inherits: whether it declares a natural key (`naturalKeyIndex`, `-1` when none), and what a child follows it in. */
export interface InheritanceBase {
	name: string;
	naturalKeyIndex: number;
	/** Whether the base records lifecycle events (`generate.lifecycle_events`): a child, whose snapshot holds the base's columns, follows it. */
	lifecycleEvents: boolean;
}

/**
 * A child's base across the whole set — `null` for an entity that does not `inherits:`, or whose base has no
 * definition in the set (the validator refuses that; a lookup-less caller gets "unknown", not a fabricated base).
 */
export function inheritanceBaseOf(
	def: Pick<EntityDefinition, 'inherits'> & { entity: { name: string } },
	definitions: Iterable<{
		entity: { name: string };
		unique_indexes?: readonly { natural_key?: boolean }[] | null;
		generate?: { lifecycle_events?: boolean } | null;
	}>,
): InheritanceBase | null {
	const d = inheritsOf(def);
	if (d === null) return null;
	for (const candidate of definitions) {
		if (candidate.entity.name === d.base) {
			return {
				name: d.base,
				naturalKeyIndex: naturalKeyIndexOf(candidate),
				lifecycleEvents: candidate.generate?.lifecycle_events !== false,
			};
		}
	}
	return null;
}

/** What `enumChoices` reads of a field: literal `choices:`, or another entity's through `choices_of: <entity>.<field>`. */
export interface EnumChoicesField {
	choices?: readonly string[];
	choices_of?: string;
	children_add_choices?: boolean;
	stored_as_text?: boolean;
}

/**
 * The kinds of a base whose discriminator says `children_add_choices: true` (LADDER-1): the ones it lists, then each
 * child's `as` that is not among them, by name, so an app adds a kind by adding a file. The ONE place that rule is
 * written: every loader of a whole entity set runs it ({@link withChildrenChoices}, and `loadEntities` over the parsed
 * model), so whoever reads a field's `choices` reads the whole list and needs no rule of its own.
 */
export function choicesWithChildren(own: readonly string[], childKinds: readonly string[]): string[] {
	return [...own, ...[...new Set(childKinds)].filter((kind) => !own.includes(kind)).sort()];
}

/**
 * `def` with its discriminator's `choices` completed from the set, when it says `children_add_choices`; else `def`
 * itself. Every loader of raw definitions returns them through this.
 */
export function withChildrenChoices<
	T extends {
		entity: { name: string };
		discriminator?: string;
		fields?: Readonly<Record<string, EnumChoicesField>>;
	},
>(def: T, definitions: Iterable<Pick<EntityDefinition, 'inherits'> & { entity: { name: string } }>): T {
	const field = def.discriminator === undefined ? undefined : def.fields?.[def.discriminator];
	if (def.discriminator === undefined || field?.children_add_choices !== true) return def;
	const kinds = inheritanceChildrenOf(def.entity.name, definitions).map((child) => child.as);
	return {
		...def,
		fields: { ...def.fields, [def.discriminator]: { ...field, choices: choicesWithChildren(field.choices ?? [], kinds) } },
	};
}

/**
 * Whether a field's own choices are kept as text and not as a Postgres enum: they grow with its children
 * (`children_add_choices`), or with the project's entities (`stored_as_text`, which only codegen sets, on the columns it
 * adds for custom fields: `withCustomFieldColumns`).
 */
export function ownChoicesAreText(field: EnumChoicesField | undefined): boolean {
	return field?.children_add_choices === true || field?.stored_as_text === true;
}

/**
 * Whether an enum field's column is plain text and not a Postgres enum: its own choices grow with its children
 * (`children_add_choices`), or they are such a field's (`choices_of:`). A kind and its table arrive in one migration,
 * and Postgres refuses to use an enum's value in the transaction that adds it (55P04).
 */
export function choicesAreText(
	field: EnumChoicesField | undefined,
	getDefinition: (entityName: string) => { fields?: Readonly<Record<string, EnumChoicesField>> } | undefined,
): boolean {
	if (field?.choices_of === undefined) return ownChoicesAreText(field);
	const [ownerName, ownerField] = field.choices_of.split('.');
	return ownChoicesAreText(getDefinition(ownerName as string)?.fields?.[ownerField as string]);
}

/**
 * The literal choice list of an enum field — its own `choices:`, or the owner's through `choices_of:
 * <entity>.<field>` (ONE hop; S1 refuses a chain). `undefined` when it cannot be read: not an enum, an unknown owner,
 * or an owner field without literal choices (the validator refuses those; "unknown", never "none").
 *
 * The ONE resolver: the validator (`resolveChoices`), the derivation (`discriminatorKindsOf`) and the templates'
 * `resolveEnumField` all take their choices from here, so a base's kinds cannot differ between the check, the DTO
 * `z.enum` and the decision whether the base has a create (`createDisabledBy`).
 */
export function enumChoices(
	field: EnumChoicesField | undefined,
	getDefinition: (entityName: string) => { fields?: Readonly<Record<string, EnumChoicesField>> } | undefined,
): string[] | undefined {
	if (field === undefined) return undefined;
	if (field.choices !== undefined && field.choices.length > 0) return [...field.choices];
	if (field.choices_of !== undefined) {
		const [ownerName, ownerField] = String(field.choices_of).split('.');
		if (ownerName === undefined || ownerField === undefined) return undefined;
		const owned = getDefinition(ownerName)?.fields?.[ownerField]?.choices;
		return owned !== undefined && owned.length > 0 ? [...owned] : undefined;
	}
	return undefined;
}

/**
 * The kinds a base's discriminator admits — `enumChoices` of the discriminator field; `null` for an entity with no
 * `discriminator:`, or when the list cannot be read from the set.
 */
export function discriminatorKindsOf(
	def: { discriminator?: string; fields?: Readonly<Record<string, EnumChoicesField>> },
	definitions: Iterable<{ entity: { name: string }; fields?: Readonly<Record<string, EnumChoicesField>> }>,
): string[] | null {
	if (typeof def.discriminator !== 'string') return null;
	const byName = new Map<string, { fields?: Readonly<Record<string, EnumChoicesField>> }>();
	for (const d of definitions) byName.set(d.entity.name, d);
	return enumChoices(def.fields?.[def.discriminator], (name) => byName.get(name)) ?? null;
}

/**
 * The kinds with no child table — the only ones a base's own `create` accepts (RFC-0006 §4.1, §5). Empty exactly when
 * every kind has a child, which is when the base has no create at all (`createDisabledBy`). The ONE computation:
 * `familyReads` (the DTO's `z.enum`, or `z.never()` when empty) and the derivation both call it.
 */
export function baseOnlyKinds(kinds: readonly string[], childKinds: readonly string[]): string[] {
	const withChild = new Set(childKinds);
	return kinds.filter((k) => !withChild.has(k));
}

/**
 * `match:` as `[local column, target column]` pairs — the ONE normaliser of the
 * two spellings (the object form, and the `[col]` shorthand for `{ col: col }`).
 * Every reader — the schema, the parsed model (`load-entities.ts`), the
 * validator, the hygen templates — goes through it. Empty without a `match:`.
 */
export function matchPairsOf(rel: { match?: readonly string[] | Readonly<Record<string, string>> | null }): Array<[string, string]> {
	const m = rel.match;
	if (m === undefined || m === null) return [];
	if (Array.isArray(m)) return m.map((c): [string, string] => [c, c]);
	return Object.entries(m as Record<string, string>);
}

/**
 * The entities a rendered entity's table depends on, besides itself (RFC-0006
 * §2): its BASE (whose table the child's two composite FKs point at,
 * and whose `.enums` module the child imports), every `match:` relationship's TARGET (which carries
 * `unique(id, <matched columns>)`), and the target of every cascading key, a part's owner first of all.
 */
export function inheritanceCounterpartNames(def: {
	base: string | null;
	relationships: Iterable<{
		type: string;
		target: string;
		match?: readonly string[] | Readonly<Record<string, string>> | null;
		/** The `on_delete:` the edge acts on, its type's default filled in (`onDeleteOf`). */
		onDelete?: RelationshipOnDelete;
	}>;
}): string[] {
	const out: string[] = [];
	if (def.base !== null) out.push(def.base);
	for (const rel of def.relationships) {
		// A cascading key's target: its repository's `delete` walks what hangs under it (FAM-1). A part's owner is one
		// (ADR-048 / PART-1), and its typed include, its edge to the parts and, for a tenant-scoped part, its
		// `unique(id, tenant)` are rendered from the part's YAML as well.
		const composite = holdsKey(rel) && matchPairsOf(rel).length > 0;
		if ((composite || rel.onDelete === 'cascade') && !out.includes(rel.target)) out.push(rel.target);
	}
	return out;
}

/** One issue: a YAML path and a message that names the entity. */
export interface InheritanceIssue {
	path: (string | number)[];
	message: string;
}

/** Whether the column is NOT NULL, for a declared field or FK column; `undefined` when not declared. */
export function columnNotNull(def: EntityDefinition, column: string): boolean | undefined {
	for (const rel of Object.values(def.relationships ?? {})) {
		if (holdsKey(rel) && rel.foreign_key === column) {
			return !foreignKeyColumnNullable(rel.nullable, def.fields[column]);
		}
	}
	const field = def.fields[column];
	if (field === undefined && userColumnOf(def)?.column === column) return true;
	return field === undefined ? undefined : !fieldColumnNullable(field);
}

/**
 * R1 (own-file half), R3, R5, R9, R11 and §8's v1 refusals for one entity.
 * Pure: returns the issues, the Zod refinement adds them.
 */
export function inheritanceIssues(def: EntityDefinition): InheritanceIssue[] {
	const issues: InheritanceIssue[] = [];
	const name = def.entity.name;
	const child = inheritsOf(def);
	const isBase = def.discriminator !== undefined;
	const add = (path: (string | number)[], message: string) => issues.push({ path, message });

	// ---- R1: `discriminator:` names a required enum with a known choice list.
	if (def.discriminator !== undefined) {
		const field = def.fields[def.discriminator];
		const where = `'${name}': discriminator '${def.discriminator}'`;
		if (field === undefined) {
			add(
				['discriminator'],
				`R1 — ${where} names no field. Declare it under fields: as a 'type: enum, required: true' field.`,
			);
		} else if (field.type !== 'enum') {
			add(['discriminator'], `R1 — ${where} must be a 'type: enum' field, but it is 'type: ${field.type}'.`);
		} else if (field.required !== true) {
			add(
				['discriminator'],
				`R1 — ${where} must be 'required: true': it is the foreign key target of every child and the tag of the union.`,
			);
		} else if (field.choices_from !== undefined) {
			add(
				['discriminator'],
				`R1 — ${where} takes its choices from a file ('choices_from'). A discriminator lists literal 'choices:' ` +
					`or takes another entity's with 'choices_of: <entity>.<field>', so the kinds are known when the family is validated.`,
			);
		} else if (!field.choices?.length && field.choices_of === undefined) {
			add(['discriminator'], `R1 — ${where} needs literal 'choices:' or 'choices_of: <entity>.<field>'.`);
		}
	}

	// ---- LADDER-1: only a discriminator has children to take choices from.
	for (const [fieldName, field] of Object.entries(def.fields)) {
		if (field.children_add_choices !== true) continue;
		const path = ['fields', fieldName, 'children_add_choices'];
		if (def.discriminator !== fieldName) {
			add(path, `'${name}.${fieldName}' is not a discriminator, so no child can add to its choices: remove children_add_choices.`);
		} else if (!field.choices?.length) {
			add(path, `'${name}.${fieldName}' adds its children's kinds to its own: list its own under 'choices:'.`);
		}
	}

	// ---- R3 (own-file half): one level. A child declares no discriminator.
	if (child !== null && isBase) {
		add(
			['discriminator'],
			`R3 — '${name}' inherits '${child.base}' and also declares 'discriminator:'. ` +
				`Inheritance is one level: a child cannot be a base.`,
		);
	}

	// ---- R9: no EAV or junction in a family.
	if (child !== null || isBase) {
		const role = child !== null ? `a child of '${child.base}'` : `the base of a family (discriminator '${def.discriminator}')`;
		if (def.eav === true) {
			add(['eav'], `R9 — '${name}' is ${role} and declares 'eav: true'. EAV is refused anywhere in a family in v1.`);
		}
		if (def.custom_fields !== undefined) {
			add(['custom_fields'], `R9 — '${name}' is ${role} and declares 'custom_fields:'. Custom fields are refused anywhere in a family.`);
		}
		if (declaredPatternNames(def.entity).includes('Junction')) {
			add(
				['entity', def.entity.patterns ? 'patterns' : 'pattern'],
				`R9 — '${name}' is ${role} and declares 'pattern: Junction'. Junctions are refused anywhere in a family in v1.`,
			);
		}
		// §8: one key shape — a uuid `id` the template emits. A declared `id` field is a second key.
		const idField = def.fields.id;
		if (child !== null && idField !== undefined) {
			add(
				['fields', 'id'],
				`'${name}' is a child of '${child.base}' and declares a field 'id'. The child's key is the base row's id ` +
					`(a primary key that is also a foreign key); it is emitted, not declared.`,
			);
		} else if (idField !== undefined && idField.type !== 'uuid') {
			add(
				['fields', 'id'],
				`'${name}' is the base of a family and declares 'id' as 'type: ${idField.type}'. A family's key is a uuid ` +
					`(a non-uuid or composite key is refused in v1).`,
			);
		}
	}

	if (child !== null) {
		// ---- R5: lifecycle and scope are declared on the base.
		if (isTenantScoped(def.tenant_scoped)) {
			add(
				['tenant_scoped'],
				`R5 — '${name}' is a child of '${child.base}' and declares 'tenant_scoped:'. Tenancy is declared on the ` +
					`base ('${child.base}') only; the child takes its column and its strict scoping from it.`,
			);
		}
		for (const behavior of lifecycleBehaviorsDeclared(def)) {
			add(
				['behaviors'],
				`R5 — '${name}' is a child of '${child.base}' and declares or implies the '${behavior}' behavior. ` +
					`'${BASE_ONLY_BEHAVIORS.join("', '")}' live on the base ` +
					`('${child.base}') only.`,
			);
		}

		// ---- §8: refused on a child in v1.
		const refuse = (key: string, path: (string | number)[], why: string) =>
			add(path, `'${name}' is a child of '${child.base}' and declares ${key}. ${why}`);
		if (declaredPatternNames(def.entity).includes('Integrated')) {
			refuse(
				"'pattern: Integrated'",
				['entity', def.entity.patterns ? 'patterns' : 'pattern'],
				"The integration upsert's conflict target and write columns are one table's, so 'Integrated' on a child is refused in v1 (RFC-0006 §4.2, S7).",
			);
		}
		if (def.entity.surface !== undefined) {
			refuse("'surface:'", ['entity', 'surface'], 'Integration surfaces are refused on a child in v1.');
		}
		if (def.integration !== undefined) {
			refuse("'integration:'", ['integration'], 'Integration is refused on a child in v1.');
		}
		if (def.detection !== undefined) {
			refuse("'detection:'", ['detection'], 'Change detection is refused on a child in v1.');
		}
		if (def.eav_value_table === true) {
			refuse("'eav_value_table: true'", ['eav_value_table'], 'An EAV value table on a child is refused in v1 (RFC-0006 §8).');
		}
	}

	// ---- R11: the natural key.
	const naturalKeys = (def.unique_indexes ?? []).flatMap((entry, i) =>
		entry.natural_key === true ? [{ entry, i }] : [],
	);
	if (naturalKeys.length > 1) {
		add(
			['unique_indexes', naturalKeys[1]!.i, 'natural_key'],
			`R11 — '${name}' marks ${naturalKeys.length} unique_indexes entries 'natural_key: true'. At most one ` +
				`entry is the ON CONFLICT target of the upsert.`,
		);
	}
	for (const { entry, i } of naturalKeys) {
		if (child !== null) {
			add(
				['unique_indexes', i, 'natural_key'],
				`R11 — '${name}' is a child of '${child.base}' and declares 'natural_key: true'. A child declares none: ` +
					`its upsert uses the base's natural key ('${child.base}').`,
			);
			continue;
		}
		if (entry.tenant === false) {
			add(
				['unique_indexes', i, 'tenant'],
				`'${name}': the upsert matches a row by its natural key, so with 'tenant: false' it could find another tenant's row. ` +
					`Remove 'tenant: false', or 'natural_key: true'.`,
			);
		}
		if (entry.fields.some((key) => typeof key !== 'string')) {
			add(
				['unique_indexes', i, 'fields'],
				`'${name}': the upsert matches a row by the columns of its natural key, so an expression can't be one. List columns.`,
			);
			continue;
		}
		if (entry.where !== undefined) {
			add(
				['unique_indexes', i, 'natural_key'],
				`R11 — '${name}': the natural_key entry ${JSON.stringify(entry.fields)} is a partial index ('where'). ` +
					`A partial index cannot be an ON CONFLICT target without its predicate; drop 'where'.`,
			);
		}
		for (const column of entry.fields as readonly string[]) {
			const notNull = columnNotNull(def, column);
			if (notNull === undefined) {
				add(
					['unique_indexes', i, 'fields'],
					`R11 — '${name}': natural_key column '${column}' is not a declared field or foreign key column.`,
				);
			} else if (!notNull && entry.nulls_not_distinct !== true) {
				// With `nulls_not_distinct: true` an empty value is a value: the constraint holds it and ON CONFLICT matches it.
				add(
					['unique_indexes', i, 'fields'],
					`R11 — '${name}': natural_key column '${column}' is nullable. Two empty values never collide, so the upsert ` +
						`would insert a second row. Declare it 'required: true', or, when having no '${column}' is itself a value of ` +
						`the key, write 'nulls_not_distinct: true' on this entry.`,
				);
			}
		}
	}

	return issues;
}
