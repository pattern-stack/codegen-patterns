/**
 * Uniques cross-validator (UNIQUE-1), over the whole parsed set, beside `validate-links.ts`: whose a unique is can only be
 * told from the set, since a part is one person's by its owner and a kind by its base (`uniqueReach`). The texts are the
 * spec's (`docs/specs/UNIQUE-1.md`, "What is refused"), and every `<fix>` they print generates.
 *
 * Like `validate-links.ts` it needs a set that passed the other checks: the callers run it last, and only then. Pure: it
 * returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity, ParsedUniqueIndex } from '../analyzer/types.js';
import { type UniqueReach, uniqueReach } from '../derived/constraints/unique-reach.js';
import { personOfRule, type UniqueColumn } from '../derived/constraints/uniques.js';
import { resolvedBehaviorNames } from '../patterns/implied-behaviors.js';
import { holdsKey } from '../schema/relationship-kinds.js';
import { versionTreesOf, versionTreeWith } from '../schema/versions.js';
import { memberTenantColumn } from '../schema/tenancy.js';
import { USER_COLUMN } from '../schema/user-column.js';
import { asDefinition } from './validate-links.js';

export interface ValidateUniquesOptions {
	/** The project's `tenancy.column` and `tables.prefix`, resolved by the caller. */
	tenancyColumn: string;
	tablePrefix: string;
}

/** A rule as written: a `unique_indexes:` entry, or a field's `unique: true`. */
interface Rule {
	readonly at: string;
	readonly entry: ParsedUniqueIndex;
}

const rulesOf = (e: ParsedEntity): Rule[] => [
	...[...e.fields.values()]
		.filter((f) => f.unique && f.name !== 'id')
		.map((f) => ({ at: `fields.${f.name}.unique`, entry: { fields: [f.name] } })),
	...e.uniqueIndexes.map((entry, i) => ({ at: `unique_indexes[${i}]`, entry })),
];

const listed = (entry: ParsedUniqueIndex) => entry.fields.map((key) => (typeof key === 'string' ? key : key.expression)).join(', ');

/** An entry as YAML, in the order an author writes it. */
function yamlEntry(entry: ParsedUniqueIndex): string {
	const fields = entry.fields.map((key) => (typeof key === 'string' ? key : `{ expression: ${JSON.stringify(key.expression)} }`));
	const rest = (['name', 'where', 'nulls_not_distinct', 'natural_key', 'tenant', 'user'] as const).flatMap((key) =>
		entry[key] === undefined ? [] : [`${key}: ${key === 'where' ? JSON.stringify(entry[key]) : String(entry[key])}`],
	);
	return `{ ${[`fields: [${fields.join(', ')}]`, ...rest].join(', ')} }`;
}

const newEntry = (entry: ParsedUniqueIndex) => `unique_indexes: [${yamlEntry(entry)}]`;

const onField = (rule: Rule) => rule.at.startsWith('fields.');

/** The rule with a word added, as the thing to write: the entry itself, or the one a field's `unique: true` moves to. */
const fixed = (rule: Rule, word: Partial<ParsedUniqueIndex>) => {
	const entry = { ...rule.entry, ...word };
	return onField(rule) ? `take 'unique: true' off '${rule.at.slice(0, -'.unique'.length)}' and write ${newEntry(entry)}` : yamlEntry(entry);
};

/**
 * What to write on `on`, another entity, for one value of `column` over its rows: the rule it has over that column with
 * the word added, or a new entry. A partial rule is left alone: it never holds over every row.
 */
function holding(on: ParsedEntity, column: string, word: Partial<ParsedUniqueIndex>): string {
	const rule = rulesOf(on).find(({ entry }) => entry.where === undefined && entry.fields.length === 1 && entry.fields[0] === column);
	if (!rule) return newEntry({ fields: [column], ...word });
	return onField(rule) ? fixed(rule, word) : `${rule.at} as ${fixed(rule, word)}`;
}

/** `user: false`, where the rows of `column` would otherwise be per person. A rule over `user_id` itself is left as written. */
const forEverybody = (reach: UniqueReach, column: string): Partial<ParsedUniqueIndex> =>
	reach.person !== null && column !== USER_COLUMN ? { user: false } : {};

export function validateUniques(entities: readonly ParsedEntity[], options: ValidateUniquesOptions): AnalysisIssue[] {
	const { tenancyColumn, tablePrefix } = options;
	const byName = new Map(entities.map((e) => [e.name, e]));
	const byTable = new Map(entities.map((e) => [e.table, e]));
	const definitions = new Map(entities.map((e) => [e.name, asDefinition(e)]));
	const scopeSet = {
		definitions: () => definitions.values(),
		definitionOf: (name: string) => definitions.get(name),
		pluralOf: (name: string) => byName.get(name)?.plural,
		tenancyColumn,
		tablePrefix,
	};
	const issues: AnalysisIssue[] = [];
	const underVersion = versionTreesOf(definitions.values());
	const issue = (severity: 'error' | 'warning', type: string, on: ParsedEntity, message: string) =>
		issues.push({ severity, type, entity: on.name, message, path: on.sourcePath });

	const read = new Map<string, UniqueReach | null>();
	/** `null`, with one error on the entity, when its own YAML doesn't let its rows' owner be told. */
	const reachOf = (e: ParsedEntity): UniqueReach | null => {
		if (!read.has(e.name)) {
			try {
				read.set(e.name, uniqueReach(e.name, scopeSet));
			} catch (err) {
				read.set(e.name, null);
				const why = err instanceof Error ? err.message : String(err);
				issue('error', 'unique_unreadable', e, `the uniques of '${e.name}' can't be checked: ${why}`);
			}
		}
		return read.get(e.name)!;
	};

	const tenantColumnOf = (e: ParsedEntity) =>
		memberTenantColumn(e.tenantScoped, e.inherits ? byName.get(e.inherits.base)?.tenantScoped : undefined, tenancyColumn);
	const userColumn = (reach: UniqueReach): UniqueColumn | null =>
		reach.person === 'row' ? { name: USER_COLUMN, prop: USER_COLUMN, nullable: false } : null;

	/** Whether a rule of `e` holds one value of `column` over every row. */
	const coversAlone = (e: ParsedEntity, reach: UniqueReach, column: string): boolean =>
		rulesOf(e).some(
			({ entry }) =>
				entry.fields.length === 1 &&
				entry.fields[0] === column &&
				entry.where === undefined &&
				personOfRule(entry, userColumn(reach)) === null,
		);

	for (const e of entities) {
		const rules = rulesOf(e);
		const reach = rules.length > 0 ? reachOf(e) : null;
		if (!reach) continue;
		for (const rule of rules) {
			const { at, entry } = rule;
			if (entry.user === false) {
				const why =
					reach.person === null
						? "'user: false' leaves out the person, and these rows are nobody's own: remove it."
						: entry.tenant === false
							? "'tenant: false' is one value for everybody already: remove 'user: false'."
							: !entry.fields.includes(USER_COLUMN)
								? null
								: entry.fields.length === 1
									? `lists only '${USER_COLUMN}', so it is one per person already: remove 'user: false'.`
									: `lists '${USER_COLUMN}', so it is per person: remove one of the two.`;
				if (why !== null) issue('error', 'unique_user_false', e, `'${e.name}' ${at}: ${why}`);
				continue;
			}
			if (entry.tenant === false) continue;
			const fix = fixed(rule, { user: false });
			if (reach.person === 'owner' && !entry.fields.includes(reach.ownerKey!)) {
				const owner = [...e.relationships.values()].find((r) => r.foreignKey === reach.ownerKey)!.target;
				// The tenant column is listed only alone, so beside the owner's key it goes: it is in front already.
				const besides = entry.fields.filter((key) => key !== tenantColumnOf(e));
				const perOwner =
					onField(rule) || besides.length < entry.fields.length
						? `Write ${newEntry({ ...entry, fields: [reach.ownerKey!, ...besides] })}${onField(rule) ? ` in place of 'unique: true'` : ''}`
						: `Add '${reach.ownerKey}' to it`;
				issue(
					'error',
					'unique_person_on_owner',
					e,
					`'${e.name}' ${at} (${listed(entry)}): these rows are one person's, by their owner '${owner}', and nothing in the rule ` +
						`says whose. Another person could take the value. ${perOwner} for one per ${owner}, or write ` +
						`'user: false' for one value for everybody: ${fix}.`,
				);
			}
			if (reach.person === 'elsewhere') {
				// Moved to a base with the column, the unique is per person there. A base that has none would refuse it again.
				const base = e.inherits && byName.get(e.inherits.base);
				const move = base && reachOf(base)?.person === 'row';
				issue(
					'error',
					'unique_person_elsewhere',
					e,
					`'${e.name}' ${at} (${listed(entry)}): these rows are one person's, but the person is not on this table, so the rule ` +
						`can't be per person. Write 'user: false' for one value for everybody: ${fix}.` +
						(move ? ` Or move the field and its unique to '${base.name}'.` : ''),
				);
			}
		}
	}

	// A `unique: true` finder whose unique became per person: two people can hold one value, and the finder then throws.
	for (const e of entities) {
		const finders = (e.queries ?? []).filter((q) => q.unique === true && !q.via && !q.by.includes(USER_COLUMN));
		const reach = finders.length > 0 ? reachOf(e) : null;
		if (reach?.person !== 'row') continue;
		const tenant = tenantColumnOf(e);
		/** The columns a finder or a rule tells rows apart by: the tenant's only when it is all there is. */
		const columns = (listed: ParsedUniqueIndex['fields']) => {
			const own = listed.filter((key) => key !== tenant);
			return own.length > 0 ? own : listed;
		};
		const within = (some: ParsedUniqueIndex['fields'], all: readonly string[]) => some.every((key) => typeof key === 'string' && all.includes(key));
		for (const finder of finders) {
			const by = columns(finder.by) as readonly string[];
			const same = rulesOf(e).filter(
				({ entry }) =>
					personOfRule(entry, userColumn(reach)) !== null && columns(entry.fields).length === by.length && within(columns(entry.fields), by),
			);
			const rule = same.find(({ entry }) => entry.where === undefined) ?? same[0];
			const held = rulesOf(e).some(
				({ entry }) =>
					personOfRule(entry, userColumn(reach)) === null &&
					(entry.where === undefined || entry.where === rule?.entry.where) &&
					within(columns(entry.fields), by),
			);
			if (!rule || held) continue;
			issue(
				'warning',
				'unique_lookup_per_person',
				e,
				`'${e.name}' queries (by: [${finder.by.join(', ')}]): 'unique: true' says one row at most, and ${rule.at} is per person, so ` +
					`two people can now hold the same value, and a reader who sees everybody's rows gets an error when two do. For one ` +
					`value for everybody, ${onField(rule) ? '' : 'write '}${fixed(rule, { user: false })}. If the finder is only for ` +
					`one person's own rows, nothing has to change.`,
			);
		}
	}

	for (const e of entities) {
		const keys = new Set([...e.relationships.values()].filter((r) => holdsKey(r)).map((r) => r.foreignKey));
		// A key of the author's own onto a generated table needs a unique Postgres can point at (42830).
		for (const field of e.fields.values()) {
			const fk = field.foreignKey;
			const target = fk && byTable.get(fk.table);
			if (!fk || !target || fk.column === 'id' || keys.has(field.name)) continue;
			const reach = reachOf(target);
			if (!reach || coversAlone(target, reach, fk.column)) continue;
			// Never a tenant's rows: `validate-references.ts` refuses a field's `foreign_key:` onto those first. Under a version a
			// unique has to tell the versions apart, so none over this column alone can be written.
			const or = versionTreeWith(target.name, underVersion)
				? ''
				: `, or write on '${target.name}': ${holding(target, fk.column, forEverybody(reach, fk.column))}`;
			issue(
				'error',
				'unique_pointed_at',
				e,
				`'${e.name}' fields.${field.name}: 'foreign_key: ${fk.table}.${fk.column}' needs a unique over exactly '${fk.column}' that ` +
					`covers every row of '${target.name}', and there is none. Point it at '${fk.table}.id'${or}.`,
			);
		}

		for (const rel of e.relationships.values()) {
			const target = byName.get(rel.target);
			if (!target) continue;
			if (rel.type === 'has_one' && !rel.through) {
				const reach = reachOf(target);
				// Keyed by the target's own user column it is one person's row, not several people's.
				const ofItsUser = reach?.person === 'row' && rel.foreignKey === USER_COLUMN;
				if (reach?.person && !ofItsUser && !coversAlone(target, reach, rel.foreignKey)) {
					issue(
						'error',
						'has_one_several_people',
						e,
						`'${e.name}' relationships.${rel.name}: has_one onto '${target.name}', whose rows are each one person's: a ${e.name} can ` +
							`have one from each, and a job would read any of them. Make it has_many, or hold it to one for everybody on ` +
							`'${target.name}': ${holding(target, rel.foreignKey, forEverybody(reach, rel.foreignKey))}.`,
					);
				}
			}
			if (holdsKey(rel) && rel.onDelete === 'set_null' && !softDeletes(target)) {
				e.uniqueIndexes.forEach((entry, i) => {
					if (entry.nulls_not_distinct !== true || !entry.fields.includes(rel.foreignKey)) return;
					// A natural key with an empty column must say `nulls_not_distinct: true` (R11).
					const or = entry.natural_key === true ? '' : `, or drop 'nulls_not_distinct: true'`;
					issue(
						'warning',
						'unique_empties_on_delete',
						e,
						`'${e.name}' relationships.${rel.name}: deleting a '${target.name}' empties '${rel.foreignKey}' here, and ` +
							`unique_indexes[${i}] (${listed(entry)}) counts two empty ones as equal, so the delete is refused (409) when the ` +
							`name is there already. Write 'on_delete: restrict' to say so before anything moves${or}.`,
					);
				});
			}
		}
	}
	return issues;

	/** Whether deleting a row of `e` marks it and empties nothing: its own `soft_delete`, or its base's. */
	function softDeletes(e: ParsedEntity): boolean {
		const of = e.inherits ? (byName.get(e.inherits.base) ?? e) : e;
		return resolvedBehaviorNames(of.behaviors, { pattern: of.pattern, patterns: of.patterns }).includes('soft_delete');
	}
}
