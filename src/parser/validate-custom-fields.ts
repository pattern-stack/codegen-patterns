/**
 * Custom fields across files. The typed ones (`custom_fields:`, FIELDS-1) are `customFieldSetIssues`, at the end.
 *
 * EAV-1: an entity with custom fields (`eav: true`) keeps them as rows of a value table
 * (`field_value`), and that table names the entity that defines them (`eav_definition_table:`). Whose a value is, its own
 * row doesn't say: its owner's does, or its definition's. So the rule reads three YAMLs, over the whole set, beside
 * `validate-parts.ts`:
 *
 *   A value entity that holds what belongs to somebody is closed to the network and to the commands table, unless it can
 *   tell whose each row is itself. It can for a tenant (`tenant_scoped`), and never for a user (UPSERT-1).
 *
 * Closed takes both lines. `api: false` alone leaves the entity in the commands table, and `generate: { commands: false }`
 * alone leaves its feed (`GATES.sync`, `src/derived/api/exposure.ts`).
 *
 * Pure: it never throws and returns issues; the CLI surfaces them. It reads raw definitions, because `ParsedEntity` carries
 * none of these keys.
 */

import type { AnalysisIssue } from '../analyzer/types.js';
import { camelCase } from '../config/file-naming.js';
import { commandsDisabledBy, exposure, waysInOf } from '../derived/api/exposure.js';
import { pascalCase } from '../derived/api/names.js';
import { customFieldColumnTwice, customFieldTableNames } from '../derived/tables/custom-fields.js';
import { EAV_FIELD_VALUE_ENTITY } from '../derived/wiring/classes.js';
import { hasUserAxis, scopeOfEntity } from '../emitters/relations/scope.js';
import { customFieldSetOf, namedKeyColumns } from '../schema/custom-fields.js';
import type { EntityDefinition } from '../schema/entity-definition.schema.js';
import { matchPairsOf } from '../schema/inheritance.js';
import { partsOf } from '../schema/parts.js';
import { memberTenantColumn, tenantColumnNotNullIssue } from '../schema/tenancy.js';
import { wayInRow } from '../targets/ways-in.js';

export interface CustomFieldsSource {
	definition: EntityDefinition;
	filePath?: string;
}

export interface ValidateCustomFieldsOptions {
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema`. */
	tenancyColumn: string;
}

/** Who one entity's rows belong to, or why that can't be worked out. */
type Whose = { readonly name: string } & ({ readonly tenant: boolean; readonly user: boolean } | { readonly unknown: string });

const quoted = (names: readonly string[]): string => names.map((n) => `'${n}'`).join(', ').replace(/, (?=[^,]*$)/, ' and ');

export function validateCustomFields(sources: readonly CustomFieldsSource[], options: ValidateCustomFieldsOptions): AnalysisIssue[] {
	const byName = new Map(sources.map(({ definition }) => [definition.entity.name, definition]));
	const scopeInput = {
		definitions: () => byName.values(),
		definitionOf: (name: string) => byName.get(name),
		pluralOf: (name: string) => byName.get(name)?.entity.plural,
		tenancyColumn: options.tenancyColumn,
	};
	/** The scope the manifest gives it, so a base's and an owner's count. One that can't be worked out is never taken for none. */
	const whose = (name: string): Whose => {
		try {
			const scope = scopeOfEntity(name, scopeInput);
			return { name, tenant: scope?.tenantScoped === true, user: hasUserAxis(scope) };
		} catch (err) {
			return { name, unknown: (err as Error).message };
		}
	};

	// An owner names no table: its values are in `field_value`, whatever that YAML says of itself.
	const owners = sources.filter(({ definition }) => definition.eav === true).map(({ definition }) => definition.entity.name);
	const open: AnalysisIssue[] = sources.flatMap(({ definition, filePath }) => {
		const { name } = definition.entity;
		const held = name === EAV_FIELD_VALUE_ENTITY ? owners : [];
		if (definition.eav_value_table !== true && held.length === 0) return [];
		// The definitions first, and with no owner in the set too: an app can save values from its own code.
		const holds = new Set([...(definition.eav_definition_table ? [definition.eav_definition_table] : []), ...held]);
		const message = openTable(definition, [...holds].map(whose), () => whose(name));
		if (message === null) return [];
		return [{ severity: 'error', type: 'custom_fields_open_value_entity', entity: name, message, ...(filePath === undefined ? {} : { path: filePath }) }];
	});
	return [...open, ...customFieldSetIssues(sources, options)];
}

/** What is wrong with leaving a value entity open, or null: it is closed, or it can tell whose each of its rows is. */
function openTable(value: EntityDefinition, holds: readonly Whose[], own: () => Whose): string | null {
	const { name } = value.entity;
	const onNetwork = exposure(value, 'sync').exposed;
	const inCommands = commandsDisabledBy(value) === null;
	if (!onNetwork && !inCommands) return null;

	const known = holds.flatMap((w) => ('unknown' in w ? [] : [w]));
	const ofUsers = known.filter((w) => w.user).map((w) => w.name);
	const ofTenants = known.filter((w) => w.tenant && !w.user).map((w) => w.name);
	const table = ofTenants.length > 0 ? own() : null;
	const needsTenant = table !== null && !('tenant' in table && table.tenant);
	const belong = (names: readonly string[], to: string) => `${quoted(names)} belong${names.length === 1 ? 's' : ''} to ${to}`;

	const reasons: string[] = [];
	if (ofUsers.length > 0) {
		reasons.push(`${belong(ofUsers, 'a user')}, and a value table can't say which one: whoever reaches '${name}' has everybody's custom fields.`);
	}
	if (needsTenant) reasons.push(`${belong(ofTenants, 'a tenant')}, and '${name}' doesn't: whoever reaches it has every tenant's custom fields.`);
	for (const w of [...holds, ...(table === null ? [] : [table])]) {
		if ('unknown' in w) reasons.push(`Whose the rows of '${w.name}' are can't be worked out, so neither can whose custom fields '${name}' holds (${w.unknown}).`);
	}
	if (reasons.length === 0) return null;

	const open = [
		...waysInOf(value).map((way) => wayInRow(way).label),
		...(onNetwork ? ['a feed'] : []),
		...(inCommands ? ['the commands table'] : []),
	];
	const missing = [...(onNetwork ? ["'api: false'"] : []), ...(inCommands ? ["'generate: { commands: false }'"] : [])];
	const close = `lose it: add ${missing.join(' and ')}. Whatever calls '${name}' itself then stops working.`;
	const tenantIsEnough = needsTenant && ofUsers.length === 0;
	return [
		...reasons,
		`Its YAML leaves open: ${open.join(', ')}.`,
		tenantIsEnough
			? `Add 'tenant_scoped: true' to it, and fill the new column for the rows it has before the new code runs. Or c${close}`
			: `C${close}`,
	].join(' ');
}

/** What the option of a custom field may not declare: the columns codegen adds, and `type`, which comes from `match:`. */
const OPTION_COLUMNS = ['key', 'position', 'type'] as const;

/**
 * `custom_fields:` and `defines_custom_fields:` over the whole set (FIELDS-1). Whatever would stop the tables from being
 * derived (a missing entity) is refused first and alone, so a set with something to refuse never reaches a render.
 */
function customFieldSetIssues(sources: readonly CustomFieldsSource[], options: ValidateCustomFieldsOptions): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	const byName = new Map(sources.map((source) => [source.definition.entity.name, source]));
	const refuse = (entity: string, message: string) => {
		const filePath = byName.get(entity)?.filePath;
		issues.push({ severity: 'error', type: 'custom_fields_set', entity, message, ...(filePath === undefined ? {} : { path: filePath }) });
	};
	const all = sources.map(({ definition }) => definition);
	const defining = all.filter((d) => d.defines_custom_fields !== undefined).map((d) => d.entity.name).sort();
	const having = all.filter((d) => d.custom_fields !== undefined).map((d) => d.entity.name).sort();

	const set = customFieldSetOf(all);
	if (!set) {
		for (const name of having) {
			refuse(name, `'${name}' has custom fields, and no entity defines them: write 'defines_custom_fields: { options: <entity> }' on the one that does.`);
		}
		return issues;
	}
	const definitions = set.definitions.entity.name;
	if (defining.length > 1) {
		const who = defining.map((n) => `'${n}'`).join(' and ');
		refuse(definitions, `${who} ${defining.length === 2 ? 'both' : 'all'} say 'defines_custom_fields'. A project has one set of custom fields: take it off one of them.`);
		return issues;
	}
	if (having.length === 0) {
		refuse(definitions, `'${definitions}' defines custom fields, and no entity has any: add 'custom_fields: true' to one.`);
		return issues;
	}
	const optionName = set.definitions.defines_custom_fields!.options;
	if (!set.option) refuse(definitions, `defines_custom_fields.options names '${optionName}', and there is no such entity.`);
	for (const owner of set.owners) {
		for (const reference of owner.references) {
			if (!byName.has(reference)) refuse(owner.definition.entity.name, `custom_fields.references names '${reference}', and there is no such entity.`);
		}
	}
	if (!set.option || issues.length > 0) return issues;

	const tied = Object.values(set.option.relationships ?? {}).some(
		(rel) =>
			rel.type === 'part_of' &&
			rel.target === definitions &&
			rel.foreign_key === 'field_id' &&
			matchPairsOf(rel).some(([local, target]) => local === 'type' && target === 'type'),
	);
	if (!tied) {
		refuse(
			optionName,
			`'${optionName}' holds the options of '${definitions}', so it needs under 'relationships:' ` +
				`field: { type: part_of, target: ${definitions}, foreign_key: field_id, inverse: options, match: [type] }.`,
		);
	}
	// A column codegen added is marked; one without the mark is the author's.
	const declared = OPTION_COLUMNS.find((column) => {
		const field = set.option!.fields?.[column];
		return field !== undefined && !('added_for_custom_fields' in field);
	});
	const optionAdds = `'${optionName}' holds the options of custom fields, so codegen adds 'key', 'position' and 'type' with their rules: `;
	if (declared !== undefined) refuse(optionName, `${optionAdds}remove '${declared}' under 'fields:'.`);
	for (const { column, key, path } of namedKeyColumns(set.option, OPTION_COLUMNS)) {
		refuse(optionName, `${optionAdds}remove '${key}: ${column}' under '${path.join('.')}'.`);
	}

	const baseOf = (def: EntityDefinition): EntityDefinition | undefined => {
		const base = typeof def.inherits === 'string' ? def.inherits : def.inherits?.base;
		return base === undefined ? undefined : byName.get(base)?.definition;
	};
	const tenantOf = (def: EntityDefinition) => memberTenantColumn(def.tenant_scoped, baseOf(def)?.tenant_scoped, options.tenancyColumn);
	const definitionsAreTenanted = tenantOf(set.definitions) !== null;
	/** Each entity a key carries the tenant of, with the first entity whose custom fields do. */
	const keyed = new Map<string, string>();
	for (const { definition: owner, references } of set.owners) {
		const name = owner.entity.name;
		const targets = references.map((reference) => byName.get(reference)!.definition);
		for (const def of [owner, set.definitions, ...targets]) {
			if (!keyed.has(def.entity.name)) keyed.set(def.entity.name, name);
		}
		const tenant = tenantOf(owner);
		if (tenant === null) {
			if (definitionsAreTenanted) {
				refuse(
					name,
					`'${name}' is shared by every tenant, and '${definitions}' is a tenant's: a value would be one tenant's on a row every tenant reads. ` +
						`Make '${name}' tenant_scoped, or '${definitions}' shared.`,
				);
			}
			for (const target of targets.filter((t) => tenantOf(t) !== null)) {
				refuse(name, `'${name}' is shared by every tenant, so its custom fields can't point at '${target.entity.name}', which is a tenant's.`);
			}
		}
		// An entity exports its table as its plural, and its row types from its name: neither may be one the value tables' file exports.
		for (const table of Object.values(customFieldTableNames(owner.entity, ''))) {
			const makes = `codegen makes for the custom fields of '${name}'`;
			for (const { entity } of all) {
				const type = pascalCase(entity.name);
				if (type === table.rowType) {
					refuse(entity.name, `'${entity.name}' is the table ${makes}: give your entity another name.`);
				} else if (entity.plural === table.export) {
					refuse(entity.name, `'${entity.name}' has 'plural: ${entity.plural}', the name of a table ${makes}: give your entity another plural.`);
				} else if (type === table.insertType) {
					refuse(entity.name, `'${entity.name}' has the class name '${type}', a type ${makes}: give your entity another name.`);
				}
			}
		}
		// A part's `inverse` is an edge of its owner, as a relationship is.
		for (const part of partsOf(name, all)) {
			if (camelCase(part.inverse) !== 'fields') continue;
			refuse(
				part.name,
				`'${name}' has custom fields, and its answers keep them under 'fields': rename the parts 'fields' ('inverse:' of '${part.name}.relationships.${part.relationship}').`,
			);
		}
		const twice = customFieldColumnTwice(name, references, tenant);
		if (twice !== null) {
			refuse(name, `'${name}' has custom fields, and the table of its values would have two columns '${twice}': give the entity another name.`);
		}
	}
	for (const [name, owner] of keyed) {
		const def = byName.get(name)!.definition;
		const base = baseOf(def);
		// A family child's tenant column is its base's.
		const holder = base ?? def;
		const message = tenantColumnNotNullIssue(holder.entity.name, holder, options.tenancyColumn, `The custom fields of '${owner}' carry the tenant in their keys`);
		if (message !== null) refuse(name, message);
	}
	return issues;
}
